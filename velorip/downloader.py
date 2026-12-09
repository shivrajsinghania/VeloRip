"""Download queue worker, yt-dlp execution, FFmpeg post-processing, and offline library persistence."""

from __future__ import annotations

import queue
import re
import shutil
import subprocess
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .config import CREATE_NO_WINDOW, JOB_TTL_SECONDS, LIBRARY_DIR, PROGRESS_RE, WORK_ROOT
from .db import add_library_item, record_usage
from .providers import (
    extract_meter_deltas,
    find_ffmpeg,
    find_yt_dlp,
    friendly_error,
    prune_caches,
    safe_int,
    subprocess_env,
)


def assert_inside_dir(base_dir: Path, candidate: Path) -> Path:
    resolved_base = base_dir.resolve()
    resolved_candidate = candidate.resolve()
    if resolved_candidate != resolved_base and resolved_base not in resolved_candidate.parents:
        raise ValueError("Path escapes confined directory.")
    return resolved_candidate


def sanitize_filename(raw_title: str, ext: str) -> str:
    safe_ext = re.sub(r"[^a-z0-9]", "", ext.lower()) or "mp4"
    cleaned = re.sub(r'[\x00-\x1f\x7f<>:"/\\|?*]+', " ", raw_title)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()[:96]
    base = cleaned or "velorip-media"
    return f"{base}.{safe_ext}"


class DownloadJob:
    def __init__(
        self,
        job_id: str,
        source: str,
        video_id: str,
        canonical_url: str,
        title: str,
        channel: str,
        thumbnail: str,
        duration: int,
        fmt: str,
        quality: str,
    ):
        self.id = job_id
        self.source = source
        self.video_id = video_id
        self.canonical_url = canonical_url
        self.title = title[:140]
        self.channel = channel[:100]
        self.thumbnail = thumbnail
        self.duration = duration
        self.format = fmt
        self.quality = quality
        self.status = "resolving"
        self.progress = 0.0
        self.speed_text = "Starting"
        self.eta_text = ""
        self.total_size_text = ""
        self.stream_phase = ""
        self.file_size_bytes: int | None = None
        self.file_name: str | None = None
        self.error_message: str | None = None
        self.work_dir = assert_inside_dir(WORK_ROOT, WORK_ROOT / job_id)
        self.output_path: Path | None = None
        self.process: subprocess.Popen[str] | None = None
        self.created_at = time.time()
        self.finished_at: float | None = None
        self.metered_bytes = 0
        self.lock = threading.Lock()
        self.listeners: list[queue.Queue[dict[str, Any] | None]] = []

    def snapshot(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "source": self.source,
            "status": self.status,
            "progress": self.progress,
            "speedText": self.speed_text,
            "etaText": self.eta_text,
            "totalSizeText": self.total_size_text,
            "streamPhase": self.stream_phase,
            "fileSizeBytes": self.file_size_bytes,
            "fileName": self.file_name,
            "errorMessage": self.error_message,
        }

    def broadcast(self) -> None:
        snap = self.snapshot()
        terminal = self.status in {"ready", "failed", "canceled"}
        with self.lock:
            for q in list(self.listeners):
                q.put(snap)
                if terminal:
                    q.put(None)
            if terminal:
                self.listeners.clear()


JOBS: dict[str, DownloadJob] = {}
JOBS_LOCK = threading.Lock()


def cleanup_dir(path_obj: Path) -> None:
    try:
        safe = assert_inside_dir(WORK_ROOT, path_obj)
        if safe.exists():
            shutil.rmtree(safe, ignore_errors=True)
    except Exception:
        pass


def _clear_dir_contents(path_obj: Path) -> None:
    safe = assert_inside_dir(WORK_ROOT, path_obj)
    if not safe.exists():
        return
    for child in safe.iterdir():
        if child.is_dir():
            shutil.rmtree(child, ignore_errors=True)
        else:
            try:
                child.unlink()
            except OSError:
                pass


def build_download_args(job: DownloadJob, output_template: str, client_profile: str | None = None) -> list[str]:
    args = [
        *find_yt_dlp(),
        "--newline",
        "--progress",
        "--no-playlist",
        "--no-part",
        "--no-warnings",
        "-o",
        output_template,
    ]
    if client_profile:
        args.extend(["--extractor-args", f"youtube:player_client={client_profile}"])

    ffmpeg_bin = find_ffmpeg()
    if ffmpeg_bin:
        args.extend(["--ffmpeg-location", ffmpeg_bin])

    if job.format == "mp4":
        height_map = {
            "2160p": "2160",
            "1440p": "1440",
            "1080p": "1080",
            "720p": "720",
            "480p": "480",
            "360p": "360",
            "240p": "240",
        }
        if ffmpeg_bin:
            if job.quality in height_map:
                h = height_map[job.quality]
                selector = (
                    f"bestvideo[height<={h}][ext=mp4][vcodec^=avc1][protocol^=http]+bestaudio[ext=m4a][protocol^=http]/"
                    f"bestvideo[height<={h}][ext=mp4][protocol^=http]+bestaudio[ext=m4a][protocol^=http]/"
                    f"bestvideo[height<={h}][protocol^=http]+bestaudio[protocol^=http]/"
                    f"bestvideo[height<={h}][ext=mp4]+bestaudio[ext=m4a]/"
                    f"bestvideo[height<={h}]+bestaudio/best[height<={h}]/best"
                )
            else:
                selector = (
                    "bestvideo[ext=mp4][vcodec^=avc1][protocol^=http]+bestaudio[ext=m4a][protocol^=http]/"
                    "bestvideo[ext=mp4][protocol^=http]+bestaudio[ext=m4a][protocol^=http]/"
                    "bestvideo[protocol^=http]+bestaudio[protocol^=http]/"
                    "bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best[ext=mp4]/best"
                )
            args.extend(["-f", selector, "--merge-output-format", "mp4"])
        else:
            if job.quality in height_map:
                h = height_map[job.quality]
                selector = (
                    f"best[height<={h}][ext=mp4][protocol^=http]/"
                    f"best[height<={h}][ext=mp4]/"
                    f"best[ext=mp4][protocol^=http]/"
                    f"best[ext=mp4]/best[protocol^=http]/best"
                )
            else:
                selector = "best[ext=mp4][protocol^=http]/best[ext=mp4]/best[protocol^=http]/best"
            args.extend(["-f", selector])
    elif job.format == "m4a" and not ffmpeg_bin:
        args.extend(["-f", "bestaudio[ext=m4a][protocol^=http]/bestaudio[ext=m4a]/bestaudio[protocol^=http]/bestaudio/best"])
    else:
        if not ffmpeg_bin:
            raise RuntimeError(
                "FFmpeg is required for MP3 conversion. Pick M4A audio (works without FFmpeg), or install FFmpeg: python -m pip install imageio-ffmpeg (37 MB)."
            )
        bitrate = {"320k": "320K", "192k": "192K", "128k": "128K"}.get(job.quality, "192K")
        args.extend(["-f", "bestaudio/best", "-x", "--audio-format", job.format, "--audio-quality", bitrate])

    args.append(job.canonical_url)
    return args


def _run_download_attempt(job: DownloadJob, template: str, client_profile: str | None) -> None:
    args = build_download_args(job, template, client_profile)
    if job.status == "canceled":
        return

    proc = subprocess.Popen(
        args,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        env=subprocess_env(),
        bufsize=1,
        shell=False,
        creationflags=CREATE_NO_WINDOW,
    )
    job.process = proc

    output_lines: list[str] = []
    dest_count = 0
    assert proc.stdout is not None
    for raw_line in proc.stdout:
        for part in raw_line.replace("\r", "\n").splitlines():
            line = part.strip()
            if not line:
                continue
            if line.startswith("VR_NET_DELTA:"):
                rx_d, tx_d, _ = extract_meter_deltas(line)
                job.metered_bytes += rx_d + tx_d
                record_usage("download", rx=rx_d, tx=tx_d)
                continue
            if job.status == "canceled":
                continue
            output_lines.append(line)

            if any(tag in line for tag in ("[Merger]", "[ExtractAudio]", "[Fixup", "[VideoRemuxer]")):
                job.status = "converting"
                job.progress = max(job.progress, 96.0)
                job.stream_phase = "Muxing" if "[Merger]" in line else "Converting"
                job.speed_text = "Processing"
                job.eta_text = "Finalizing"
                job.broadcast()
                continue

            if line.startswith("[download] Destination:"):
                dest_count += 1
                job.status = "downloading"
                job.progress = max(job.progress, 8.0)
                job.speed_text = "Starting"
                lower_dest = line.lower()
                if lower_dest.endswith((".m4a", ".opus", ".aac", ".mp3")) or dest_count >= 2:
                    job.stream_phase = "Audio (2/2)" if job.format == "mp4" else "Audio"
                elif job.format == "mp4":
                    job.stream_phase = "Video (1/2)" if find_ffmpeg() else "Video"
                else:
                    job.stream_phase = "Media"
                job.broadcast()
                continue

            if line.startswith("[youtube]"):
                lower_line = line.lower()
                if "downloading webpage" in lower_line:
                    job.speed_text = "Fetching video page"
                    job.progress = max(job.progress, 3.0)
                    job.broadcast()
                elif "player api" in lower_line or "downloading metadata" in lower_line:
                    job.speed_text = "Resolving streams"
                    job.progress = max(job.progress, 5.0)
                    job.broadcast()
                elif "m3u8 information" in lower_line:
                    job.speed_text = "Reading stream manifest"
                    job.progress = max(job.progress, 7.0)
                    job.broadcast()
                continue

            match = PROGRESS_RE.match(line)
            if match:
                pct = min(99.0, max(0.0, float(match.group(1))))
                job.status = "downloading"
                if pct >= job.progress or job.progress < 15.0:
                    job.progress = round(pct, 1)
                elif job.progress >= 90.0:
                    job.progress = min(95.0, round(90.0 + pct * 0.05, 1))
                if match.group(2):
                    job.total_size_text = match.group(2).strip()
                if match.group(3) and match.group(3) != "Unknown":
                    job.speed_text = match.group(3)
                if match.group(4) and match.group(4) != "Unknown":
                    job.eta_text = match.group(4)
                job.broadcast()

    ret_code = proc.wait()
    job.process = None

    if job.status == "canceled":
        return

    if ret_code != 0:
        raise RuntimeError(friendly_error("\n".join(output_lines[-20:])))


def run_job_thread(job: DownloadJob) -> None:
    try:
        job.work_dir.mkdir(parents=True, exist_ok=True)
        template = str(assert_inside_dir(job.work_dir, job.work_dir / "media.%(ext)s"))

        if job.status == "canceled":
            return

        has_ffmpeg = find_ffmpeg() is not None
        if job.format == "mp4" and not has_ffmpeg:
            client_profiles = ["android,ios", "ios_producer,web_safari,default", "default,android"]
        else:
            client_profiles = [None, "android,ios", "ios,android,ios_producer,web_safari"]

        job.status = "downloading"
        job.progress = 2.0
        job.speed_text = "Connecting"
        job.broadcast()

        last_err: Exception | None = None
        for idx, profile in enumerate(client_profiles):
            if job.status == "canceled":
                cleanup_dir(job.work_dir)
                return
            try:
                if idx > 0:
                    _clear_dir_contents(job.work_dir)
                    job.status = "downloading"
                    job.progress = max(job.progress, 3.0)
                    job.speed_text = "Retrying stream"
                    job.eta_text = ""
                    job.broadcast()
                _run_download_attempt(job, template, profile)
                last_err = None
                break
            except Exception as err:
                last_err = err
                if job.format == "mp3" and not has_ffmpeg:
                    break

        if job.status == "canceled":
            cleanup_dir(job.work_dir)
            return

        if last_err is not None:
            raise last_err

        files = [
            p for p in job.work_dir.iterdir()
            if p.is_file() and not p.name.endswith((".part", ".ytdl"))
        ]
        if not files:
            raise RuntimeError("Download finished but output file could not be located.")

        chosen = next((p for p in files if p.suffix.lower() == f".{job.format}"), files[0])
        safe_src = assert_inside_dir(job.work_dir, chosen)
        ext = safe_src.suffix.lstrip(".") or job.format
        friendly_name = sanitize_filename(job.title, ext)

        # Persist completed media file in LIBRARY_DIR so it works offline even after restart
        LIBRARY_DIR.mkdir(parents=True, exist_ok=True)
        dest_name = f"{job.id}_{friendly_name}"
        dest_path = assert_inside_dir(LIBRARY_DIR, LIBRARY_DIR / dest_name)
        shutil.move(str(safe_src), str(dest_path))
        cleanup_dir(job.work_dir)

        file_size = dest_path.stat().st_size
        job.output_path = dest_path
        job.file_size_bytes = file_size
        job.file_name = friendly_name
        job.status = "ready"
        job.progress = 100.0
        job.speed_text = "Done"
        job.eta_text = "0s"
        job.finished_at = time.time()

        fallback_rx = file_size if job.metered_bytes == 0 else 0
        record_usage("download", rx=fallback_rx, count=1)

        add_library_item({
            "id": job.id,
            "source": job.source,
            "videoId": job.video_id,
            "url": job.canonical_url,
            "title": job.title,
            "channel": job.channel,
            "thumbnail": job.thumbnail,
            "duration": job.duration,
            "format": job.format,
            "quality": job.quality,
            "fileName": friendly_name,
            "filePath": str(dest_path),
            "fileSizeBytes": file_size,
            "downloadedAt": datetime.now(timezone.utc).isoformat(),
        })
        job.broadcast()
    except Exception as err:
        if job.status == "canceled":
            cleanup_dir(job.work_dir)
            return
        job.status = "failed"
        job.error_message = str(err)
        job.speed_text = ""
        job.eta_text = ""
        job.finished_at = time.time()
        cleanup_dir(job.work_dir)
        job.broadcast()


def gc_loop() -> None:
    while True:
        time.sleep(60)
        now = time.time()
        with JOBS_LOCK:
            for job_id in list(JOBS.keys()):
                job = JOBS[job_id]
                age = now - (job.finished_at or job.created_at)
                if age > JOB_TTL_SECONDS and not job.listeners:
                    if job.process and job.process.poll() is None:
                        job.process.kill()
                    cleanup_dir(job.work_dir)
                    JOBS.pop(job_id, None)
        prune_caches()


def terminate_all_jobs() -> None:
    """Terminate active download processes cleanly on app exit."""
    with JOBS_LOCK:
        for job in list(JOBS.values()):
            job.status = "canceled"
            if job.process and job.process.poll() is None:
                try:
                    job.process.terminate()
                except Exception:
                    pass
            cleanup_dir(job.work_dir)
