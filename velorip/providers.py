"""Media provider logic for YouTube and Dailymotion (URL validation, search, suggest, inspect, preview)."""

from __future__ import annotations

import importlib.util
import json
import math
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from .config import (
    ALLOWED_DAILYMOTION_HOSTS,
    ALLOWED_PREVIEW_QUALITIES,
    ALLOWED_YOUTUBE_HOSTS,
    DAILYMOTION_VIDEO_ID_RE,
    INSPECT_CACHE_TTL_SECONDS,
    MAX_SEARCH_RESULTS,
    METER_FILE,
    PLAYLIST_ID_RE,
    PREVIEW_CACHE_TTL_SECONDS,
    SUGGEST_CACHE_TTL_SECONDS,
    YOUTUBE_VIDEO_ID_RE,
)
from .db import record_usage

_YT_DLP_INSTALL_LOCK = threading.Lock()
_PREVIEW_CACHE: dict[str, dict[str, Any]] = {}
_PREVIEW_CACHE_LOCK = threading.Lock()
_PREVIEW_INFLIGHT_LOCKS: dict[str, threading.Lock] = {}

_SUGGEST_CACHE: dict[str, tuple[float, list[str]]] = {}
_SUGGEST_CACHE_LOCK = threading.Lock()

_INSPECT_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_INSPECT_CACHE_LOCK = threading.Lock()

_SEARCH_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_SEARCH_CACHE_LOCK = threading.Lock()


def safe_int(value: Any, default: int = 0) -> int:
    if value is None or isinstance(value, bool):
        return default
    try:
        return int(float(value))
    except (TypeError, ValueError):
        return default


def safe_float(value: Any, default: float = 0.0) -> float:
    if value is None or isinstance(value, bool):
        return default
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def subprocess_env() -> dict[str, str]:
    import os

    env = os.environ.copy()
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"
    env["PYTHONUNBUFFERED"] = "1"
    return env


def is_yt_dlp_ready() -> bool:
    return importlib.util.find_spec("yt_dlp") is not None or shutil.which("yt-dlp") is not None


def _python_yt_dlp_cmd() -> list[str]:
    if METER_FILE.is_file():
        return [sys.executable, "-u", str(METER_FILE)]
    return [sys.executable, "-u", "-m", "yt_dlp"]


def find_yt_dlp() -> list[str]:
    if importlib.util.find_spec("yt_dlp") is not None:
        return _python_yt_dlp_cmd()
    found = shutil.which("yt-dlp")
    if found:
        return [found]

    with _YT_DLP_INSTALL_LOCK:
        if importlib.util.find_spec("yt_dlp") is not None:
            return _python_yt_dlp_cmd()
        try:
            print("Installing yt-dlp automatically via pip...")
            subprocess.check_call(
                [sys.executable, "-m", "pip", "install", "--quiet", "yt-dlp"],
                shell=False,
            )
            importlib.invalidate_caches()
            if importlib.util.find_spec("yt_dlp") is not None:
                return _python_yt_dlp_cmd()
        except Exception:
            pass

    raise RuntimeError(
        "yt-dlp is not installed yet. Run this once in your terminal: python -m pip install yt-dlp"
    )


def find_ffmpeg() -> str | None:
    found = shutil.which("ffmpeg")
    if found:
        return found
    if importlib.util.find_spec("imageio_ffmpeg") is not None:
        try:
            import imageio_ffmpeg  # type: ignore[import-not-found]

            exe = imageio_ffmpeg.get_ffmpeg_exe()
            if exe and Path(exe).is_file():
                return exe
        except Exception:
            pass
    return None


def extract_meter_deltas(text: str) -> tuple[int, int, str]:
    rx_total = 0
    tx_total = 0
    clean_lines: list[str] = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("VR_NET_DELTA:"):
            parts = stripped.split(":")
            if len(parts) == 3:
                rx_total += safe_int(parts[1], 0)
                tx_total += safe_int(parts[2], 0)
            continue
        clean_lines.append(line)
    return rx_total, tx_total, "\n".join(clean_lines)


def friendly_error(stderr: str) -> str:
    lower = stderr.lower()
    if "private video" in lower:
        return "This video is private and cannot be accessed."
    if "unavailable" in lower:
        return "This video is unavailable or removed."
    if "not a bot" in lower:
        return "YouTube requested bot verification. Try updating yt-dlp (pip install -U yt-dlp) or check your network."
    if "confirm your age" in lower or "sign in" in lower:
        return "This video requires sign-in or age verification."
    if "playlist does not exist" in lower:
        return "Playlist not found or set to private."
    if "requested format is not available" in lower:
        if find_ffmpeg() is None:
            return "No single-file MP4 format was available without FFmpeg. Try M4A audio, or install FFmpeg (python -m pip install imageio-ffmpeg)."
        return "Requested format is not available for this video. Try another quality or format."
    if "getaddrinfo failed" in lower or "timed out" in lower or "unable to download webpage" in lower:
        return "Network connection failed or timed out. Check your internet and try again."
    for line in stderr.splitlines():
        clean = line.strip()
        if clean.startswith("ERROR:"):
            return re.sub(r"^ERROR:\s*(\[[^\]]+\]\s*[^:]+:\s*)?", "", clean)[:180]
    return "Could not extract media. Please check the link and try again."


def run_yt_dlp_json(args: list[str], timeout: int = 45, usage_category: str = "navigation") -> dict[str, Any]:
    yt_dlp_cmd = find_yt_dlp()
    try:
        proc = subprocess.run(
            [*yt_dlp_cmd, *args],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=subprocess_env(),
            timeout=timeout,
            shell=False,
        )
    except subprocess.TimeoutExpired as err:
        raise RuntimeError("Upstream took too long to respond. Please try again.") from err

    rx_bytes, tx_bytes, clean_stderr = extract_meter_deltas(proc.stderr or "")
    if rx_bytes == 0 and proc.stdout:
        rx_bytes = len(proc.stdout.encode("utf-8", errors="ignore"))
    record_usage(usage_category, rx=rx_bytes, tx=tx_bytes, count=1)

    if proc.returncode != 0:
        raise RuntimeError(friendly_error(clean_stderr or proc.stdout))
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError as err:
        raise RuntimeError("Received invalid metadata from yt-dlp. Try updating yt-dlp.") from err


def validate_media_url(raw_input: str) -> dict[str, Any] | None:
    trimmed = raw_input.strip()
    if not trimmed or len(trimmed) > 2048:
        return None

    normalized = trimmed
    if not re.match(r"^https?://", normalized, re.IGNORECASE):
        if re.match(r"^(www\.|m\.|music\.|touch\.)?(youtube\.com|youtu\.be|dailymotion\.com|dai\.ly)/", normalized, re.IGNORECASE):
            normalized = f"https://{normalized}"
        else:
            return None

    parsed = urllib.parse.urlparse(normalized)
    if parsed.scheme not in {"http", "https"}:
        return None
    if parsed.username or parsed.password or parsed.port is not None:
        return None

    host = (parsed.hostname or "").lower()
    segments = [seg for seg in parsed.path.split("/") if seg]

    # Dailymotion URLs
    if host in ALLOWED_DAILYMOTION_HOSTS:
        if host == "dai.ly" and segments and DAILYMOTION_VIDEO_ID_RE.match(segments[0]):
            vid = segments[0]
            return {
                "source": "dailymotion",
                "originalUrl": trimmed,
                "canonicalUrl": f"https://www.dailymotion.com/video/{vid}",
                "kind": "video",
                "videoId": vid,
                "playlistId": None,
                "playlistUrl": None,
            }
        first = segments[0].lower() if segments else ""
        if first == "video" and len(segments) >= 2 and DAILYMOTION_VIDEO_ID_RE.match(segments[1]):
            vid = segments[1]
            return {
                "source": "dailymotion",
                "originalUrl": trimmed,
                "canonicalUrl": f"https://www.dailymotion.com/video/{vid}",
                "kind": "video",
                "videoId": vid,
                "playlistId": None,
                "playlistUrl": None,
            }
        if first == "embed" and len(segments) >= 3 and segments[1].lower() == "video" and DAILYMOTION_VIDEO_ID_RE.match(segments[2]):
            vid = segments[2]
            return {
                "source": "dailymotion",
                "originalUrl": trimmed,
                "canonicalUrl": f"https://www.dailymotion.com/video/{vid}",
                "kind": "video",
                "videoId": vid,
                "playlistId": None,
                "playlistUrl": None,
            }
        if first == "playlist" and len(segments) >= 2 and PLAYLIST_ID_RE.match(segments[1]):
            pl_id = segments[1]
            pl_url = f"https://www.dailymotion.com/playlist/{pl_id}"
            return {
                "source": "dailymotion",
                "originalUrl": trimmed,
                "canonicalUrl": pl_url,
                "kind": "playlist",
                "playlistId": pl_id,
                "playlistUrl": pl_url,
            }
        return None

    # YouTube URLs
    if host not in ALLOWED_YOUTUBE_HOSTS:
        return None

    query = urllib.parse.parse_qs(parsed.query)
    list_vals = query.get("list", [])
    playlist_id = list_vals[0] if list_vals and PLAYLIST_ID_RE.match(list_vals[0]) else None

    video_id = None
    if host == "youtu.be":
        if segments and YOUTUBE_VIDEO_ID_RE.match(segments[0]):
            video_id = segments[0]
    else:
        first = segments[0].lower() if segments else ""
        if first == "watch":
            v_vals = query.get("v", [])
            if v_vals and YOUTUBE_VIDEO_ID_RE.match(v_vals[0]):
                video_id = v_vals[0]
        elif first in {"shorts", "embed", "live", "v"} and len(segments) >= 2:
            if YOUTUBE_VIDEO_ID_RE.match(segments[1]):
                video_id = segments[1]
        elif first == "playlist" and playlist_id:
            pl_url = f"https://www.youtube.com/playlist?list={playlist_id}"
            return {
                "source": "youtube",
                "originalUrl": trimmed,
                "canonicalUrl": pl_url,
                "kind": "playlist",
                "playlistId": playlist_id,
                "playlistUrl": pl_url,
            }

    if video_id:
        return {
            "source": "youtube",
            "originalUrl": trimmed,
            "canonicalUrl": f"https://www.youtube.com/watch?v={video_id}",
            "kind": "video",
            "videoId": video_id,
            "playlistId": playlist_id,
            "playlistUrl": f"https://www.youtube.com/playlist?list={playlist_id}" if playlist_id else None,
        }

    if playlist_id:
        pl_url = f"https://www.youtube.com/playlist?list={playlist_id}"
        return {
            "source": "youtube",
            "originalUrl": trimmed,
            "canonicalUrl": pl_url,
            "kind": "playlist",
            "playlistId": playlist_id,
            "playlistUrl": pl_url,
        }

    return None


def validate_video_id_for_source(source: str, video_id: str) -> bool:
    if source == "youtube":
        return bool(YOUTUBE_VIDEO_ID_RE.match(video_id))
    if source == "dailymotion":
        return bool(DAILYMOTION_VIDEO_ID_RE.match(video_id))
    return False


def canonical_video_url(source: str, video_id: str) -> str:
    if source == "dailymotion":
        return f"https://www.dailymotion.com/video/{video_id}"
    return f"https://www.youtube.com/watch?v={video_id}"


def extract_urls(text: str) -> list[str]:
    tokens = [t.strip() for t in re.split(r"[\r\n\s,]+", text) if t.strip()]
    seen: set[str] = set()
    result: list[str] = []
    for token in tokens:
        if token not in seen:
            seen.add(token)
            result.append(token)
        if len(result) >= 50:
            break
    return result


def build_thumbnail_url(video_id: str, source: str = "youtube") -> str:
    if source == "youtube" and YOUTUBE_VIDEO_ID_RE.match(video_id):
        return f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
    return ""


def build_original_thumbnail_url(video_id: str, source: str = "youtube") -> str:
    if source == "youtube" and YOUTUBE_VIDEO_ID_RE.match(video_id):
        return f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg"
    return ""


def build_default_formats(duration_seconds: int) -> list[dict[str, Any]]:
    dur = max(1, duration_seconds or 180)
    return [
        {"format": "mp4", "quality": "1080p", "label": "1080p Full HD", "detail": "MP4 · H.264 + AAC", "estimatedBytes": round(dur * 2800 * 1000 / 8), "isExactSize": False, "resolution": "1920x1080", "category": "video"},
        {"format": "mp4", "quality": "720p", "label": "720p HD", "detail": "MP4 · H.264 + AAC", "estimatedBytes": round(dur * 1450 * 1000 / 8), "isExactSize": False, "resolution": "1280x720", "category": "video"},
        {"format": "mp4", "quality": "480p", "label": "480p SD", "detail": "MP4 · H.264 + AAC", "estimatedBytes": round(dur * 720 * 1000 / 8), "isExactSize": False, "resolution": "854x480", "category": "video"},
        {"format": "mp4", "quality": "360p", "label": "360p Compact", "detail": "MP4 · H.264 + AAC", "estimatedBytes": round(dur * 420 * 1000 / 8), "isExactSize": False, "resolution": "640x360", "category": "video"},
        {"format": "mp4", "quality": "240p", "label": "240p Data Saver", "detail": "MP4 · H.264 + AAC", "estimatedBytes": round(dur * 240 * 1000 / 8), "isExactSize": False, "resolution": "426x240", "category": "video"},
        {"format": "mp3", "quality": "320k", "label": "320 kbps High", "detail": "MP3 · Transcoded Audio", "estimatedBytes": round(dur * 320 * 1000 / 8), "isExactSize": False, "resolution": "Audio", "category": "audio"},
        {"format": "mp3", "quality": "192k", "label": "192 kbps Standard", "detail": "MP3 · Transcoded Audio", "estimatedBytes": round(dur * 192 * 1000 / 8), "isExactSize": False, "resolution": "Audio", "category": "audio"},
        {"format": "mp3", "quality": "128k", "label": "128 kbps Compact", "detail": "MP3 · Transcoded Audio", "estimatedBytes": round(dur * 128 * 1000 / 8), "isExactSize": False, "resolution": "Audio", "category": "audio"},
        {"format": "m4a", "quality": "192k", "label": "192 kbps AAC", "detail": "M4A · Native AAC Stream", "estimatedBytes": round(dur * 192 * 1000 / 8), "isExactSize": False, "resolution": "Audio", "category": "audio"},
    ]


def _is_direct_stream(fmt: dict[str, Any]) -> bool:
    proto = str(fmt.get("protocol") or "").lower()
    return "m3u8" not in proto


def _pick_best_video_stream(matching: list[dict[str, Any]]) -> dict[str, Any]:
    direct = [f for f in matching if _is_direct_stream(f)]
    pool = direct if direct else matching

    def _score(f: dict[str, Any]) -> tuple[int, int, int, float, int]:
        is_mp4 = 1 if f.get("ext") == "mp4" else 0
        is_avc = 1 if str(f.get("vcodec") or "").startswith("avc1") else 0
        has_exact = 1 if safe_int(f.get("filesize"), 0) > 0 else 0
        tbr = safe_float(f.get("tbr"), 0.0)
        h = safe_int(f.get("height"), 0)
        return (is_mp4 and is_avc, is_mp4, h, tbr, has_exact)

    return max(pool, key=_score)


def build_formats_from_info(info: dict[str, Any]) -> list[dict[str, Any]]:
    duration = safe_int(info.get("duration"), 180) or 180
    raw_formats = info.get("formats")
    if not isinstance(raw_formats, list) or not raw_formats:
        return build_default_formats(duration)

    audio_streams = [
        f for f in raw_formats
        if isinstance(f, dict) and f.get("vcodec") == "none" and f.get("acodec") not in {None, "none"}
    ]
    direct_audio = [f for f in audio_streams if _is_direct_stream(f)]
    audio_pool = direct_audio if direct_audio else audio_streams
    m4a_pool = [f for f in audio_pool if f.get("ext") == "m4a"]

    best_audio = 0
    best_audio_exact = False
    m4a_exact_bytes = 0
    m4a_approx_bytes = 0
    m4a_abr = 0.0

    def _audio_bytes(f: dict[str, Any]) -> tuple[int, bool, float]:
        exact_sz = safe_int(f.get("filesize"), 0)
        approx_sz = safe_int(f.get("filesize_approx"), 0)
        abr_val = safe_float(f.get("abr") or f.get("tbr"), 0.0)
        abr_bytes = round(duration * abr_val * 1000 / 8) if abr_val > 0 else 0
        return (exact_sz or approx_sz or abr_bytes, exact_sz > 0, abr_val)

    selected_audio_pool = m4a_pool if m4a_pool else audio_pool
    if selected_audio_pool:
        best_a = max(selected_audio_pool, key=lambda f: (safe_float(f.get("abr") or f.get("tbr"), 0.0), safe_int(f.get("filesize"), 0)))
        best_audio, best_audio_exact, _ = _audio_bytes(best_a)

    if m4a_pool:
        best_m4a = max(m4a_pool, key=lambda f: (safe_float(f.get("abr") or f.get("tbr"), 0.0), safe_int(f.get("filesize"), 0)))
        m4a_sz, m4a_is_exact, m4a_abr = _audio_bytes(best_m4a)
        if m4a_is_exact:
            m4a_exact_bytes = m4a_sz
        else:
            m4a_approx_bytes = m4a_sz

    heights: set[int] = {
        safe_int(f.get("height"), 0)
        for f in raw_formats
        if isinstance(f, dict) and safe_int(f.get("height"), 0) > 0 and f.get("vcodec") != "none"
    }

    if best_audio <= 0:
        best_audio = round(duration * 128 * 1000 / 8)

    max_height = max(heights) if heights else 1080
    presets = [
        ("2160p", 1441, 2160, "2160p 4K UHD", "MP4 · Ultra HD", 14000),
        ("1440p", 1081, 1440, "1440p 2K QHD", "MP4 · Quad HD", 8000),
        ("1080p", 721, 1080, "1080p Full HD", "MP4 · Full HD", 2800),
        ("720p", 481, 720, "720p HD", "MP4 · High Def", 1450),
        ("480p", 361, 480, "480p SD", "MP4 · Standard", 720),
        ("360p", 241, 360, "360p Compact", "MP4 · Compact", 420),
        ("240p", 160, 240, "240p Data Saver", "MP4 · Data Saver", 240),
    ]

    video_opts: list[dict[str, Any]] = []
    for quality, min_h, max_h, label, detail, fallback_kbps in presets:
        if max_h > max_height and max_h > 360:
            continue
        matching = [
            f for f in raw_formats
            if isinstance(f, dict) and min_h <= safe_int(f.get("height"), 0) <= max_h and f.get("vcodec") != "none"
        ]
        if not matching and max_h > 360:
            continue

        est = round(duration * fallback_kbps * 1000 / 8)
        is_exact = False
        res_text = f"{round(max_h * 16 / 9)}x{max_h}"
        codec_detail = detail

        if matching:
            preferred = _pick_best_video_stream(matching)
            w = safe_int(preferred.get("width"), 0)
            h = safe_int(preferred.get("height"), 0)
            fps = safe_int(preferred.get("fps"), 0)
            if w > 0 and h > 0:
                res_text = f"{w}x{h}" + (f" · {fps}fps" if fps > 30 else "")
            vcodec_raw = str(preferred.get("vcodec") or "").split(".")[0]
            if vcodec_raw:
                codec_detail = f"MP4 · {vcodec_raw.upper()} + AAC"

            exact_v = safe_int(preferred.get("filesize"), 0)
            approx_v = safe_int(preferred.get("filesize_approx"), 0)
            tbr_v = safe_float(preferred.get("tbr"), 0.0)
            vbytes = exact_v or approx_v or (round(duration * tbr_v * 1000 / 8) if tbr_v > 0 else 0)
            if vbytes > 0:
                needs_audio = preferred.get("acodec") == "none"
                est = vbytes + (best_audio if needs_audio else 0)
                is_exact = exact_v > 0 and (not needs_audio or best_audio_exact)

        video_opts.append({
            "format": "mp4",
            "quality": quality,
            "label": label,
            "detail": codec_detail,
            "estimatedBytes": est,
            "isExactSize": is_exact,
            "resolution": res_text,
            "category": "video",
        })

    audio_opts = [opt for opt in build_default_formats(duration) if opt["category"] == "audio"]
    for opt in audio_opts:
        if opt["format"] == "m4a" and (m4a_exact_bytes or m4a_approx_bytes):
            opt["estimatedBytes"] = m4a_exact_bytes or m4a_approx_bytes
            opt["isExactSize"] = m4a_exact_bytes > 0
            if m4a_abr > 0:
                opt["label"] = f"{round(m4a_abr)} kbps AAC"
    return video_opts + audio_opts


def fetch_oembed(video_id: str) -> dict[str, Any] | None:
    try:
        url = (
            "https://www.youtube.com/oembed?url="
            + urllib.parse.quote(f"https://www.youtube.com/watch?v={video_id}", safe="")
            + "&format=json"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            if resp.status == 200:
                raw = resp.read()
                record_usage("navigation", rx=len(raw), tx=len(url.encode("utf-8")), count=1)
                return json.loads(raw.decode("utf-8"))
    except Exception:
        return None
    return None


def inspect_single_video(video_id: str, canonical_url: str, source: str = "youtube") -> dict[str, Any]:
    cache_key = f"{source}:{video_id}"
    now = time.time()
    with _INSPECT_CACHE_LOCK:
        cached = _INSPECT_CACHE.get(cache_key)
        if cached and (now - cached[0]) < INSPECT_CACHE_TTL_SECONDS:
            return cached[1]

    try:
        try:
            info = run_yt_dlp_json(
                [
                    "--dump-single-json",
                    "--no-playlist",
                    "--no-warnings",
                    "--skip-download",
                    canonical_url,
                ],
                timeout=45,
                usage_category="navigation",
            )
        except Exception:
            if source == "youtube":
                info = run_yt_dlp_json(
                    [
                        "--dump-single-json",
                        "--no-playlist",
                        "--no-warnings",
                        "--skip-download",
                        "--extractor-args",
                        "youtube:player_client=android,ios,ios_producer",
                        canonical_url,
                    ],
                    timeout=45,
                    usage_category="navigation",
                )
            else:
                raise

        vid = info.get("id") or video_id
        formats = build_formats_from_info(info)
        max_h = max(
            (safe_int(f.get("height"), 0) for f in (info.get("formats") or []) if isinstance(f, dict) and f.get("vcodec") != "none"),
            default=0,
        )
        result = {
            "source": source,
            "videoId": vid,
            "url": canonical_video_url(source, vid),
            "title": info.get("title") or "Untitled Video",
            "channel": info.get("channel") or info.get("uploader") or ("Dailymotion" if source == "dailymotion" else "YouTube"),
            "duration": safe_int(info.get("duration"), 0),
            "thumbnail": info.get("thumbnail") or build_thumbnail_url(vid, source),
            "thumbnailOriginal": info.get("thumbnail") or build_original_thumbnail_url(vid, source),
            "maxHeight": max_h,
            "viewCount": info.get("view_count"),
            "formats": formats,
        }
        with _INSPECT_CACHE_LOCK:
            if len(_INSPECT_CACHE) >= 100:
                oldest = min(_INSPECT_CACHE.keys(), key=lambda k: _INSPECT_CACHE[k][0])
                _INSPECT_CACHE.pop(oldest, None)
            _INSPECT_CACHE[cache_key] = (time.time(), result)
        return result
    except Exception as primary_err:
        if source == "youtube":
            oembed = fetch_oembed(video_id)
            if oembed and oembed.get("title"):
                return {
                    "source": "youtube",
                    "videoId": video_id,
                    "url": canonical_video_url("youtube", video_id),
                    "title": oembed["title"],
                    "channel": oembed.get("author_name") or "YouTube",
                    "duration": 0,
                    "thumbnail": oembed.get("thumbnail_url") or build_thumbnail_url(video_id, "youtube"),
                    "thumbnailOriginal": oembed.get("thumbnail_url") or build_original_thumbnail_url(video_id, "youtube"),
                    "maxHeight": 0,
                    "viewCount": None,
                    "formats": build_default_formats(180),
                }
        raise primary_err


def inspect_playlist(playlist_url: str, source: str = "youtube") -> dict[str, Any]:
    info = run_yt_dlp_json(
        ["--flat-playlist", "--dump-single-json", "--no-warnings", "--playlist-end", "100", playlist_url],
        timeout=60,
        usage_category="navigation",
    )
    entries = info.get("entries") or []
    items: list[dict[str, Any]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        vid = str(entry.get("id") or "").strip()
        title = str(entry.get("title") or "").strip()
        if not vid or title in {"[Private video]", "[Deleted video]"}:
            continue
        dur = safe_int(entry.get("duration"), 0)
        thumbs = entry.get("thumbnails") or []
        thumb = thumbs[-1].get("url") if thumbs and isinstance(thumbs[-1], dict) else build_thumbnail_url(vid, source)
        items.append({
            "source": source,
            "videoId": vid,
            "url": canonical_video_url(source, vid),
            "title": title or "Untitled Track",
            "channel": entry.get("channel") or entry.get("uploader") or info.get("channel") or info.get("uploader") or source.title(),
            "duration": dur,
            "thumbnail": thumb or build_thumbnail_url(vid, source),
            "formats": build_default_formats(dur),
        })

    if not items:
        raise RuntimeError("This playlist has no publicly downloadable videos.")

    return {
        "kind": "playlist",
        "source": source,
        "playlistTitle": info.get("title") or f"{source.title()} Playlist",
        "playlistChannel": info.get("channel") or info.get("uploader") or source.title(),
        "playlistUrl": playlist_url,
        "totalCount": len(items),
        "items": items,
        "errors": [],
    }


def inspect_input(raw_input: str, prefer_playlist: bool = False) -> dict[str, Any]:
    tokens = extract_urls(raw_input)
    if not tokens:
        raise ValueError("Paste a YouTube or Dailymotion video/playlist link.")

    if len(tokens) == 1:
        parsed = validate_media_url(tokens[0])
        if not parsed:
            raise ValueError("Enter a valid YouTube or Dailymotion video/playlist link.")
        source = parsed["source"]
        if parsed["kind"] == "playlist" or (prefer_playlist and parsed.get("playlistUrl")):
            return inspect_playlist(parsed["playlistUrl"], source=source)
        video = inspect_single_video(parsed["videoId"], parsed["canonicalUrl"], source=source)
        return {
            "kind": "video",
            "source": source,
            "playlistUrl": parsed.get("playlistUrl"),
            "totalCount": 1,
            "items": [video],
            "errors": [],
        }

    items: list[dict[str, Any]] = []
    errors: list[dict[str, str]] = []
    seen_keys: set[str] = set()

    for token in tokens:
        parsed = validate_media_url(token)
        if not parsed:
            errors.append({"url": token, "reason": "Not a recognized YouTube or Dailymotion URL."})
            continue
        source = parsed["source"]
        try:
            if parsed["kind"] == "playlist":
                pl = inspect_playlist(parsed["canonicalUrl"], source=source)
                for vid in pl["items"]:
                    k = f"{source}:{vid['videoId']}"
                    if k not in seen_keys:
                        seen_keys.add(k)
                        items.append(vid)
            else:
                vid = inspect_single_video(parsed["videoId"], parsed["canonicalUrl"], source=source)
                k = f"{source}:{vid['videoId']}"
                if k not in seen_keys:
                    seen_keys.add(k)
                    items.append(vid)
        except Exception as err:
            errors.append({"url": token, "reason": str(err)})

    if not items and errors:
        raise RuntimeError(errors[0]["reason"])

    return {
        "kind": "batch",
        "totalCount": len(items),
        "items": items,
        "errors": errors,
    }


def _tokenize_search_text(text: str) -> list[str]:
    return re.findall(r"[^\W_]+", text.lower(), re.UNICODE)


def _levenshtein_similarity(a: str, b: str) -> float:
    if a == b:
        return 1.0
    la, lb = len(a), len(b)
    if la == 0 or lb == 0:
        return 0.0
    if abs(la - lb) > max(la, lb) * 0.5:
        return 0.0
    prev = list(range(lb + 1))
    for i, ca in enumerate(a, 1):
        curr = [i]
        for j, cb in enumerate(b, 1):
            cost = 0 if ca == cb else 1
            curr.append(min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost))
        prev = curr
    dist = prev[lb]
    return 1.0 - (dist / max(la, lb))


def _token_match_strength(q_tok: str, doc_tokens: list[str]) -> float:
    if not doc_tokens:
        return 0.0
    best = 0.0
    for dt in doc_tokens:
        if dt == q_tok:
            return 1.0
        if len(q_tok) >= 4 and len(dt) >= 4:
            if dt.startswith(q_tok) or q_tok.startswith(dt):
                ratio = min(len(q_tok), len(dt)) / max(len(q_tok), len(dt))
                if ratio >= 0.72:
                    best = max(best, 0.9 * ratio)
                    continue
        sim = _levenshtein_similarity(q_tok, dt)
        if sim >= 0.75:
            best = max(best, sim)
    return best


def _canonicalize_query_via_suggest(query: str) -> str:
    """Use spell-aware query completion to fix typos universally without altering user intent."""
    q_tokens = _tokenize_search_text(query)
    if not q_tokens:
        return query
    try:
        suggestions = fetch_suggestions(query, engine="youtube")
    except Exception:
        return query
    if not suggestions:
        return query

    best_cand = query
    best_score = 0.0
    q_joined = "".join(q_tokens)

    for cand in suggestions[:6]:
        c_tokens = _tokenize_search_text(cand)
        if not c_tokens or c_tokens == q_tokens:
            continue

        if len(c_tokens) == len(q_tokens):
            pair_sims: list[float] = []
            valid = True
            for qt, ct in zip(q_tokens, c_tokens):
                if qt == ct:
                    pair_sims.append(1.0)
                    continue
                sim = _levenshtein_similarity(qt, ct)
                same_head = bool(qt and ct and qt[0] == ct[0] and len(qt) >= 4 and len(ct) >= 4)
                if sim >= 0.70 or (same_head and sim >= 0.62):
                    pair_sims.append(sim)
                else:
                    valid = False
                    break
            if valid:
                avg_sim = sum(pair_sims) / len(pair_sims)
                if avg_sim > best_score:
                    best_score = avg_sim
                    best_cand = cand
        elif abs(len(c_tokens) - len(q_tokens)) <= 1:
            c_joined = "".join(c_tokens)
            sim_joined = _levenshtein_similarity(q_joined, c_joined)
            if sim_joined >= 0.85 and sim_joined > best_score:
                best_score = sim_joined
                best_cand = cand

    return best_cand


def _search_dailymotion_api(query: str, limit: int) -> list[dict[str, Any]]:
    extended_fields = (
        "id,title,duration,owner.screenname,owner.verified,channel,tags,explicit,"
        "thumbnail_240_url,thumbnail_480_url,views_total,url"
    )
    core_fields = "id,title,duration,owner.screenname,thumbnail_240_url,thumbnail_480_url,views_total,url"

    def _fetch(fields: str) -> dict[str, Any]:
        url = (
            "https://api.dailymotion.com/videos?search="
            + urllib.parse.quote(query)
            + f"&fields={fields}&limit={limit}&sort=relevance&family_filter=true"
        )
        req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            raw = resp.read()
            record_usage("search", rx=len(raw), tx=len(url.encode("utf-8")), count=1)
            return json.loads(raw.decode("utf-8"))

    try:
        data = _fetch(extended_fields)
    except urllib.error.HTTPError as err:
        if err.code == 400:
            data = _fetch(core_fields)
        else:
            raise

    rows = data.get("list") or []
    items: list[dict[str, Any]] = []
    seen: set[str] = set()
    for idx, row in enumerate(rows):
        if not isinstance(row, dict):
            continue
        if row.get("explicit") is True or row.get("is_explicit") is True:
            continue
        vid = str(row.get("id") or "").strip()
        if not DAILYMOTION_VIDEO_ID_RE.match(vid) or vid in seen:
            continue
        seen.add(vid)
        thumb = str(row.get("thumbnail_240_url") or row.get("thumbnail_480_url") or "")
        thumb_orig = str(row.get("thumbnail_480_url") or thumb)
        raw_tags = row.get("tags")
        tags_text = " ".join(str(t) for t in raw_tags) if isinstance(raw_tags, list) else str(raw_tags or "")
        items.append({
            "source": "dailymotion",
            "videoId": vid,
            "url": f"https://www.dailymotion.com/video/{vid}",
            "title": str(row.get("title") or "Untitled Video"),
            "channel": str(row.get("owner.screenname") or "Dailymotion"),
            "duration": safe_int(row.get("duration"), 0),
            "viewCount": row.get("views_total"),
            "thumbnail": thumb,
            "thumbnailOriginal": thumb_orig,
            "_tags": tags_text,
            "_category": str(row.get("channel") or ""),
            "_verified": bool(row.get("owner.verified")),
            "_api_rank": idx,
        })
    return items


def _rank_and_filter_dailymotion(
    candidates: list[dict[str, Any]],
    effective_query: str,
    raw_query: str,
    limit: int,
) -> list[dict[str, Any]]:
    if not candidates:
        return []

    q_tokens = _tokenize_search_text(effective_query)
    raw_tokens = _tokenize_search_text(raw_query)
    if not q_tokens:
        q_tokens = raw_tokens

    n_docs = len(candidates)
    doc_records: list[dict[str, Any]] = []
    for item in candidates:
        title_toks = _tokenize_search_text(item.get("title", ""))
        tag_toks = _tokenize_search_text(item.get("_tags", ""))
        chan_toks = _tokenize_search_text(item.get("channel", ""))
        all_toks = title_toks + tag_toks + chan_toks
        doc_records.append({
            "item": item,
            "title_toks": title_toks,
            "tag_toks": tag_toks,
            "chan_toks": chan_toks,
            "all_toks": all_toks,
        })

    if not q_tokens:
        cleaned = []
        for rec in doc_records[:limit]:
            out = {k: v for k, v in rec["item"].items() if not k.startswith("_")}
            cleaned.append(out)
        return cleaned

    # Compute IDF weights across the candidate pool
    dfs: dict[str, int] = {}
    for qt in q_tokens:
        dfs[qt] = sum(1 for rec in doc_records if _token_match_strength(qt, rec["all_toks"]) >= 0.78)

    idfs: dict[str, float] = {
        qt: max(0.5, math.log(1.0 + (n_docs - dfs[qt] + 0.5) / (dfs[qt] + 0.5)))
        for qt in q_tokens
    }

    # Identify primary anchor token: non-numeric token weighted by specificity (IDF, length, earliest position)
    non_num = [qt for qt in q_tokens if not qt.isdigit()]
    anchor_pool = non_num if non_num else q_tokens
    pos_map = {qt: idx for idx, qt in enumerate(q_tokens)}
    anchor_sorted = sorted(
        set(anchor_pool),
        key=lambda t: (round(idfs[t] + min(len(t), 12) * 0.18, 4), len(t), -pos_map.get(t, 99)),
        reverse=True,
    )
    primary_anchors = anchor_sorted[:1]

    eff_lower = effective_query.lower()
    scored: list[dict[str, Any]] = []

    for rec in doc_records:
        item = rec["item"]
        matched_count = 0
        bm25_sum = 0.0
        anchor_hits = 0

        for qt in q_tokens:
            t_score = _token_match_strength(qt, rec["title_toks"])
            g_score = _token_match_strength(qt, rec["tag_toks"])
            c_score = _token_match_strength(qt, rec["chan_toks"])
            best_f = max(t_score, g_score, c_score)
            if best_f >= 0.75:
                matched_count += 1
            field_w = t_score * 2.2 + g_score * 1.1 + c_score * 0.65
            bm25_sum += idfs[qt] * field_w
            if qt in primary_anchors and best_f >= 0.75:
                anchor_hits += 1

        # Also credit raw query tokens in case user typed an intentional brand/spelling
        if raw_tokens != q_tokens:
            for rt in raw_tokens:
                if rt not in q_tokens and _token_match_strength(rt, rec["title_toks"] + rec["tag_toks"]) >= 0.85:
                    bm25_sum += 1.0
                    if rt not in primary_anchors:
                        anchor_hits = max(anchor_hits, 1)

        title_lower = item.get("title", "").lower()
        phrase_bonus = 2.0 if eff_lower in title_lower else 0.0
        views = max(0, safe_int(item.get("viewCount"), 0))
        pop_bonus = 0.12 * math.log10(views + 10) + (0.45 if item.get("_verified") else 0.0)
        coverage = matched_count / len(q_tokens)
        total_score = bm25_sum + phrase_bonus + pop_bonus

        scored.append({
            "item": item,
            "anchor_hits": anchor_hits,
            "coverage": coverage,
            "score": total_score,
            "api_rank": item.get("_api_rank", 999),
        })

    # If enough candidates match the primary anchor(s), exclude off-topic tail candidates
    anchor_matched = [s for s in scored if s["anchor_hits"] > 0]
    if len(q_tokens) >= 2 and len(anchor_matched) >= min(limit, 3):
        pool = [s for s in scored if s["anchor_hits"] > 0 or s["coverage"] >= 0.85]
    else:
        pool = scored

    pool.sort(
        key=lambda s: (
            s["anchor_hits"] > 0,
            round(s["coverage"], 2),
            s["score"],
            -s["api_rank"],
        ),
        reverse=True,
    )

    out_items: list[dict[str, Any]] = []
    for s in pool[:limit]:
        cleaned = {k: v for k, v in s["item"].items() if not k.startswith("_")}
        out_items.append(cleaned)
    return out_items


def search_media(raw_query: str, engine: str = "youtube", limit: int = 12) -> dict[str, Any]:
    query = re.sub(r"\s+", " ", raw_query).strip()
    if not query:
        raise ValueError("Enter a search query.")
    if len(query) > 200:
        raise ValueError("Search query is too long (max 200 characters).")

    safe_engine = "dailymotion" if engine == "dailymotion" else "youtube"
    safe_limit = max(1, min(MAX_SEARCH_RESULTS, limit))
    cache_key = f"{safe_engine}:{safe_limit}:{query.lower()}"

    now = time.time()
    with _SEARCH_CACHE_LOCK:
        cached = _SEARCH_CACHE.get(cache_key)
        if cached and (now - cached[0]) < INSPECT_CACHE_TTL_SECONDS:
            return cached[1]

    items: list[dict[str, Any]] = []
    if safe_engine == "dailymotion":
        effective_query = _canonicalize_query_via_suggest(query)
        pool_limit = min(50, max(30, safe_limit * 3))
        candidates: list[dict[str, Any]] = []
        seen_dm: set[str] = set()

        try:
            for q_variant in ([effective_query, query] if effective_query.lower() != query.lower() else [query]):
                batch = _search_dailymotion_api(q_variant, pool_limit)
                for row in batch:
                    if row["videoId"] not in seen_dm:
                        seen_dm.add(row["videoId"])
                        candidates.append(row)
                if len(candidates) >= pool_limit:
                    break
            items = _rank_and_filter_dailymotion(candidates, effective_query, query, safe_limit)
        except Exception:
            info = run_yt_dlp_json(
                ["--flat-playlist", "--dump-single-json", "--no-warnings", f"dmsearch{pool_limit}:{effective_query}"],
                timeout=45,
                usage_category="search",
            )
            seen_ids: set[str] = set()
            for idx, entry in enumerate(info.get("entries") or []):
                if not isinstance(entry, dict):
                    continue
                vid = str(entry.get("id") or "").strip()
                if not DAILYMOTION_VIDEO_ID_RE.match(vid) or vid in seen_ids:
                    continue
                seen_ids.add(vid)
                thumbs = entry.get("thumbnails") or []
                thumb = str(thumbs[-1].get("url") or "") if thumbs and isinstance(thumbs[-1], dict) else ""
                candidates.append({
                    "source": "dailymotion",
                    "videoId": vid,
                    "url": canonical_video_url("dailymotion", vid),
                    "title": str(entry.get("title") or "Untitled Video"),
                    "channel": entry.get("channel") or entry.get("uploader") or "Dailymotion",
                    "duration": safe_int(entry.get("duration"), 0),
                    "viewCount": entry.get("view_count"),
                    "thumbnail": thumb,
                    "thumbnailOriginal": thumb,
                    "_tags": "",
                    "_verified": False,
                    "_api_rank": idx,
                })
            items = _rank_and_filter_dailymotion(candidates, effective_query, query, safe_limit)
    else:
        info = run_yt_dlp_json(
            ["--flat-playlist", "--dump-single-json", "--no-warnings", f"ytsearch{safe_limit}:{query}"],
            timeout=45,
            usage_category="search",
        )
        seen_ids = set()
        for entry in info.get("entries") or []:
            if not isinstance(entry, dict):
                continue
            vid = str(entry.get("id") or "").strip()
            title = str(entry.get("title") or "").strip()
            if not YOUTUBE_VIDEO_ID_RE.match(vid) or vid in seen_ids:
                continue
            if title in {"[Private video]", "[Deleted video]"}:
                continue
            seen_ids.add(vid)
            dur = safe_int(entry.get("duration"), 0)
            thumbs = entry.get("thumbnails") or []
            thumb = ""
            if isinstance(thumbs, list) and thumbs:
                last_thumb = thumbs[-1]
                if isinstance(last_thumb, dict):
                    thumb = str(last_thumb.get("url") or "")
            items.append({
                "source": "youtube",
                "videoId": vid,
                "url": canonical_video_url("youtube", vid),
                "title": title or "Untitled Video",
                "channel": entry.get("channel") or entry.get("uploader") or "YouTube",
                "duration": dur,
                "viewCount": entry.get("view_count"),
                "thumbnail": thumb or build_thumbnail_url(vid, "youtube"),
                "thumbnailOriginal": build_original_thumbnail_url(vid, "youtube"),
            })

    result = {
        "kind": "search",
        "engine": safe_engine,
        "query": query,
        "limit": safe_limit,
        "totalCount": len(items),
        "items": items,
    }
    with _SEARCH_CACHE_LOCK:
        if len(_SEARCH_CACHE) >= 80:
            oldest = min(_SEARCH_CACHE.keys(), key=lambda k: _SEARCH_CACHE[k][0])
            _SEARCH_CACHE.pop(oldest, None)
        _SEARCH_CACHE[cache_key] = (time.time(), result)
    return result


def fetch_suggestions(raw_query: str, engine: str = "youtube") -> list[str]:
    query = re.sub(r"\s+", " ", raw_query).strip()
    if not query or len(query) > 120:
        return []
    safe_engine = "dailymotion" if engine == "dailymotion" else "youtube"
    key = f"{safe_engine}:{query.lower()}"
    now = time.time()
    with _SUGGEST_CACHE_LOCK:
        cached = _SUGGEST_CACHE.get(key)
        if cached and (now - cached[0]) < SUGGEST_CACHE_TTL_SECONDS:
            return cached[1]

    # Use Google/YouTube query autocomplete for clean spell-aware query completions on both engines
    suggestions: list[str] = []
    url = (
        "https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q="
        + urllib.parse.quote(query)
    )
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    try:
        with urllib.request.urlopen(req, timeout=4) as resp:
            raw = resp.read()
            record_usage("search", rx=len(raw), tx=len(url.encode("utf-8")), count=1)
            payload = json.loads(raw.decode("utf-8"))
            if isinstance(payload, list) and len(payload) >= 2 and isinstance(payload[1], list):
                suggestions = [str(s).strip() for s in payload[1] if isinstance(s, str) and s.strip()][:10]
    except Exception:
        pass

    if suggestions:
        with _SUGGEST_CACHE_LOCK:
            if len(_SUGGEST_CACHE) >= 128:
                oldest = min(_SUGGEST_CACHE.keys(), key=lambda k: _SUGGEST_CACHE[k][0])
                _SUGGEST_CACHE.pop(oldest, None)
            _SUGGEST_CACHE[key] = (now, suggestions)
    return suggestions


def _short_side(fmt: dict[str, Any]) -> int:
    w = safe_int(fmt.get("width"), 0)
    h = safe_int(fmt.get("height"), 0)
    return min(w, h) if (w > 0 and h > 0) else h


def _is_preview_http_stream(fmt: dict[str, Any]) -> bool:
    url = str(fmt.get("url") or "")
    if not url.startswith(("http://", "https://")):
        return False
    proto = str(fmt.get("protocol") or "").lower()
    if proto not in {"", "http", "https"}:
        return False
    return "manifest" not in url.lower() and ".m3u8" not in url.lower()


def _pick_best_audio_stream(raw_formats: list[dict[str, Any]]) -> dict[str, Any] | None:
    audio_candidates: list[dict[str, Any]] = []
    for f in raw_formats:
        if not isinstance(f, dict):
            continue
        if not _is_preview_http_stream(f):
            continue
        if f.get("vcodec") != "none" or f.get("acodec") in {None, "none"}:
            continue
        audio_candidates.append(f)

    if not audio_candidates:
        return None

    # Prefer low-to-medium bitrate m4a/aac or webm/opus (48-160 kbps) to save mobile hotspot data
    def _audio_score(f: dict[str, Any]) -> tuple[int, int, float]:
        ext = str(f.get("ext") or "").lower()
        abr = safe_float(f.get("abr") or f.get("tbr"), 128.0)
        is_m4a = 1 if ext in {"m4a", "mp4"} else 0
        reasonable_bitrate = 1 if 40 <= abr <= 160 else 0
        return (is_m4a, reasonable_bitrate, -abs(abr - 96.0))

    return max(audio_candidates, key=_audio_score)


def pick_preview_streams(
    raw_formats: list[dict[str, Any]],
    mode: str = "hover",
    preferred_quality: str = "240p",
) -> dict[str, Any] | None:
    target_q = preferred_quality if preferred_quality in ALLOWED_PREVIEW_QUALITIES else "240p"
    target_p = int(target_q.rstrip("p"))

    direct_videos: list[tuple[dict[str, Any], int]] = []
    hls_videos: list[tuple[dict[str, Any], int]] = []

    for f in raw_formats:
        if not isinstance(f, dict):
            continue
        url = str(f.get("url") or "")
        if not url.startswith(("http://", "https://")):
            continue
        if f.get("vcodec") in {None, "none"}:
            continue
        ss = _short_side(f)
        if ss <= 0:
            continue
        if _is_preview_http_stream(f):
            direct_videos.append((f, ss))
        else:
            proto = str(f.get("protocol") or "").lower()
            if "m3u8" in proto or ".m3u8" in url.lower():
                hls_videos.append((f, ss))

    def _video_score(pair: tuple[dict[str, Any], int], goal_p: int, prefer_muxed: bool) -> tuple[int, int, int, int, int]:
        f, ss = pair
        ext = str(f.get("ext") or "").lower()
        vcodec = str(f.get("vcodec") or "").lower()
        is_avc = 1 if (ext == "mp4" and vcodec.startswith("avc1")) else 0
        is_vp9 = 1 if (ext == "webm" and vcodec.startswith(("vp9", "vp09"))) else 0
        is_mp4 = 1 if ext == "mp4" else 0
        has_audio = 1 if f.get("acodec") not in {None, "none"} else 0
        mux_score = has_audio if prefer_muxed else 0
        return (mux_score, is_avc, is_vp9, is_mp4, -abs(ss - goal_p))

    def _select_from_pool(pool: list[tuple[dict[str, Any], int]], prefer_muxed: bool) -> tuple[dict[str, Any], str] | None:
        if not pool:
            return None
        # Build quality preference order starting with user's preferred_quality (default 240p -> 360p fallback)
        if target_p == 144:
            tiers = [("144p", 90, 179), ("240p", 180, 240), ("360p", 241, 360)]
        elif target_p == 240:
            tiers = [("240p", 180, 240), ("360p", 241, 360), ("144p", 90, 179)]
        elif target_p == 360:
            tiers = [("360p", 241, 360), ("240p", 180, 240), ("480p", 361, 480)]
        else:
            tiers = [("480p", 361, 480), ("360p", 241, 360), ("240p", 180, 240)]

        for label, lo, hi in tiers:
            matches = [p for p in pool if lo <= p[1] <= hi]
            if matches:
                goal = int(label.rstrip("p"))
                best_fmt, _ = max(matches, key=lambda p: _video_score(p, goal, prefer_muxed))
                return best_fmt, label
        return None

    prefer_muxed = mode == "watch"
    picked = _select_from_pool(direct_videos, prefer_muxed)
    is_hls = False
    if not picked and hls_videos:
        picked = _select_from_pool(hls_videos, prefer_muxed)
        is_hls = picked is not None

    if not picked:
        return None

    video_fmt, quality_label = picked
    has_muxed_audio = video_fmt.get("acodec") not in {None, "none"}
    audio_fmt = None
    if mode == "watch" and not has_muxed_audio:
        audio_fmt = _pick_best_audio_stream(raw_formats)

    return {
        "video": video_fmt,
        "audio": audio_fmt,
        "quality": quality_label,
        "isHls": is_hls,
        "hasMuxedAudio": has_muxed_audio,
        "hasAudio": has_muxed_audio or (audio_fmt is not None),
    }


def _get_preview_lock(cache_key: str) -> threading.Lock:
    with _PREVIEW_CACHE_LOCK:
        lock = _PREVIEW_INFLIGHT_LOCKS.get(cache_key)
        if lock is None:
            lock = threading.Lock()
            _PREVIEW_INFLIGHT_LOCKS[cache_key] = lock
        return lock


def evict_preview_cache(cache_key: str) -> None:
    with _PREVIEW_CACHE_LOCK:
        _PREVIEW_CACHE.pop(cache_key, None)


def prune_caches() -> None:
    now = time.time()
    with _PREVIEW_CACHE_LOCK:
        for k in list(_PREVIEW_CACHE.keys()):
            if (now - _PREVIEW_CACHE[k]["cachedAt"]) > PREVIEW_CACHE_TTL_SECONDS:
                _PREVIEW_CACHE.pop(k, None)
    with _INSPECT_CACHE_LOCK:
        for k in list(_INSPECT_CACHE.keys()):
            if (now - _INSPECT_CACHE[k][0]) > INSPECT_CACHE_TTL_SECONDS:
                _INSPECT_CACHE.pop(k, None)
    with _SEARCH_CACHE_LOCK:
        for k in list(_SEARCH_CACHE.keys()):
            if (now - _SEARCH_CACHE[k][0]) > INSPECT_CACHE_TTL_SECONDS:
                _SEARCH_CACHE.pop(k, None)


def resolve_preview_stream(
    source: str,
    video_id: str,
    mode: str = "hover",
    preferred_quality: str = "240p",
    force_refresh: bool = False,
) -> dict[str, Any]:
    safe_source = "dailymotion" if source == "dailymotion" else "youtube"
    if not validate_video_id_for_source(safe_source, video_id):
        raise ValueError("Invalid video ID.")

    safe_mode = "watch" if mode == "watch" else "hover"
    safe_q = preferred_quality if preferred_quality in ALLOWED_PREVIEW_QUALITIES else "240p"
    cache_key = f"{safe_source}:{video_id}:{safe_mode}:{safe_q}"

    now = time.time()
    if not force_refresh:
        with _PREVIEW_CACHE_LOCK:
            cached = _PREVIEW_CACHE.get(cache_key)
            if cached and (now - cached["cachedAt"]) < PREVIEW_CACHE_TTL_SECONDS:
                return cached

    lock = _get_preview_lock(cache_key)
    with lock:
        now = time.time()
        if not force_refresh:
            with _PREVIEW_CACHE_LOCK:
                cached = _PREVIEW_CACHE.get(cache_key)
                if cached and (now - cached["cachedAt"]) < PREVIEW_CACHE_TTL_SECONDS:
                    return cached

        canon_url = canonical_video_url(safe_source, video_id)
        client_attempts: list[list[str]] = [[]]
        if safe_source == "youtube":
            client_attempts.append(["--extractor-args", "youtube:player_client=android,web"])

        picked: dict[str, Any] | None = None
        chosen_info: dict[str, Any] = {}
        last_err: Exception | None = None

        for extra_args in client_attempts:
            try:
                info = run_yt_dlp_json(
                    [
                        "--dump-single-json",
                        "--no-playlist",
                        "--no-warnings",
                        "--skip-download",
                        *extra_args,
                        canon_url,
                    ],
                    timeout=30,
                    usage_category="preview",
                )
                candidate = pick_preview_streams(info.get("formats") or [], mode=safe_mode, preferred_quality=safe_q)
                if candidate:
                    picked = candidate
                    chosen_info = info
                    break
            except Exception as err:
                last_err = err

        if not picked:
            if last_err:
                raise last_err
            raise RuntimeError(f"No {safe_q} or 360p preview stream is available for this video.")

        v_fmt = picked["video"]
        a_fmt = picked["audio"]

        def _extract_headers(fmt: dict[str, Any]) -> dict[str, str]:
            raw_h = fmt.get("http_headers") or chosen_info.get("http_headers") or {}
            hdrs = {str(k): str(v) for k, v in raw_h.items() if isinstance(k, str) and isinstance(v, str)}
            if "User-Agent" not in hdrs:
                hdrs["User-Agent"] = "Mozilla/5.0"
            return hdrs

        ext = str(v_fmt.get("ext") or "mp4").lower()
        content_type = "video/webm" if ext == "webm" and not picked["isHls"] else "video/mp4"

        audio_info = None
        if a_fmt:
            a_ext = str(a_fmt.get("ext") or "m4a").lower()
            audio_info = {
                "url": str(a_fmt["url"]),
                "headers": _extract_headers(a_fmt),
                "contentType": "audio/webm" if a_ext == "webm" else "audio/mp4",
            }

        entry = {
            "cacheKey": cache_key,
            "source": safe_source,
            "videoId": video_id,
            "mode": safe_mode,
            "quality": picked["quality"],
            "isHls": picked["isHls"],
            "hasMuxedAudio": picked["hasMuxedAudio"],
            "hasAudio": picked["hasAudio"],
            "ext": ext,
            "contentType": content_type,
            "width": safe_int(v_fmt.get("width"), 0),
            "height": safe_int(v_fmt.get("height"), 0),
            "url": str(v_fmt["url"]),
            "headers": _extract_headers(v_fmt),
            "audio": audio_info,
            "cachedAt": time.time(),
        }
        with _PREVIEW_CACHE_LOCK:
            _PREVIEW_CACHE[cache_key] = entry
        return entry
