"""HTTP server, API routing, static file serving, and range-enabled media streaming."""

from __future__ import annotations

import json
import mimetypes
import os
import queue
import re
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from .config import (
    ALLOWED_AUDIO_QUALITIES,
    ALLOWED_FORMATS,
    ALLOWED_VIDEO_QUALITIES,
    CREATE_NO_WINDOW,
    DATA_DIR,
    HOST,
    IS_FROZEN,
    LIBRARY_DIR,
    LIVE_SOURCE_FILE,
    MAX_ACTIVE_JOBS,
    PACKAGE_DIR,
    PORT,
    ROOT_DIR,
    STATIC_DIR,
    THUMB_CACHE_MAX,
    is_allowed_thumb_host,
)
from .db import (
    clear_library,
    delete_library_item,
    get_library_file_info,
    get_settings,
    get_usage_summary,
    init_db,
    list_library_items,
    record_usage,
    reset_usage,
    update_settings,
)
from .downloader import (
    JOBS,
    JOBS_LOCK,
    DownloadJob,
    assert_inside_dir,
    cleanup_dir,
    gc_loop,
    run_job_thread,
    terminate_all_jobs,
)
from .providers import (
    evict_preview_cache,
    fetch_suggestions,
    find_ffmpeg,
    find_yt_dlp,
    inspect_input,
    is_yt_dlp_ready,
    resolve_preview_stream,
    safe_int,
    search_media,
    validate_media_url,
    warm_yt_dlp,
)

_THUMB_CACHE: dict[str, tuple[str, bytes]] = {}
_THUMB_CACHE_LOCK = threading.Lock()


class VeloRipHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt: str, *args: Any) -> None:
        pass

    def _write_safe(self, data: bytes) -> bool:
        try:
            self.wfile.write(data)
            return True
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            self.close_connection = True
            return False

    def send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self._write_safe(body)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            self.close_connection = True

    def read_json_body(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        if length <= 0 or length > 65536:
            raise ValueError("Invalid request body size.")
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("Expected JSON object.")
        return data

    def serve_static(self, rel_path: str) -> None:
        target = "index.html" if rel_path in {"", "/"} else rel_path.lstrip("/")
        try:
            file_path = assert_inside_dir(STATIC_DIR, STATIC_DIR / target)
        except ValueError:
            self.send_json(HTTPStatus.FORBIDDEN, {"error": "Forbidden"})
            return

        if not file_path.exists() or not file_path.is_file():
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})
            return

        mime, _ = mimetypes.guess_type(str(file_path))
        if file_path.suffix.lower() == ".js":
            mime = "application/javascript; charset=utf-8"
        data = file_path.read_bytes()
        try:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", mime or "application/octet-stream")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self._write_safe(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            self.close_connection = True

    def _serve_local_media_file(self, file_path: Path, file_name: str, fmt: str, inline: bool) -> None:
        mime_map = {
            "mp4": "video/mp4",
            "mp3": "audio/mpeg",
            "m4a": "audio/mp4",
            "webm": "video/webm" if fmt == "mp4" else "audio/webm",
            "opus": "audio/opus",
            "mkv": "video/x-matroska",
        }
        actual_ext = file_path.suffix.lstrip(".").lower() or fmt
        ascii_name = re.sub(r"[^\x20-\x7E]", "_", file_name).replace('"', "")
        utf8_name = urllib.parse.quote(file_name)
        size = file_path.stat().st_size
        disposition = "inline" if inline else "attachment"
        content_type = mime_map.get(actual_ext, "application/octet-stream")

        range_header = self.headers.get("Range")
        start = 0
        end = size - 1
        partial = False

        if range_header and size > 0:
            m = re.match(r"^bytes=(\d*)-(\d*)$", range_header.strip())
            if m and (m.group(1) or m.group(2)):
                partial = True
                if m.group(1):
                    start = int(m.group(1))
                    end = int(m.group(2)) if m.group(2) else size - 1
                else:
                    suffix_len = int(m.group(2))
                    start = max(0, size - suffix_len)
                    end = size - 1
                if start >= size or end < start:
                    try:
                        self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                        self.send_header("Content-Range", f"bytes */{size}")
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                        self.close_connection = True
                    return
                end = min(end, size - 1)

        length = (end - start + 1) if size > 0 else 0
        try:
            self.send_response(HTTPStatus.PARTIAL_CONTENT if partial else HTTPStatus.OK)
            self.send_header("Content-Type", content_type)
            self.send_header("Accept-Ranges", "bytes")
            self.send_header("Content-Length", str(length))
            if partial:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            self.send_header(
                "Content-Disposition",
                f'{disposition}; filename="{ascii_name}"; filename*=UTF-8\'\'{utf8_name}',
            )
            self.send_header("Cache-Control", "no-store")
            self.end_headers()

            with file_path.open("rb") as fh:
                if start > 0:
                    fh.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = fh.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            self.close_connection = True

    def _serve_thumbnail_proxy(self, raw_url: str) -> None:
        if not raw_url or len(raw_url) > 1024:
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid thumbnail URL."})
            return
        parsed_u = urllib.parse.urlparse(raw_url)
        host = (parsed_u.hostname or "").lower()
        if parsed_u.scheme != "https" or not is_allowed_thumb_host(host):
            self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Disallowed thumbnail host."})
            return

        with _THUMB_CACHE_LOCK:
            cached = _THUMB_CACHE.get(raw_url)

        if cached is None:
            req = urllib.request.Request(raw_url, headers={"User-Agent": "Mozilla/5.0"})
            try:
                with urllib.request.urlopen(req, timeout=8) as resp:
                    data = resp.read()
                    ctype = resp.headers.get("Content-Type") or "image/jpeg"
                    record_usage("navigation", rx=len(data), tx=len(raw_url.encode("utf-8")), count=1)
            except urllib.error.HTTPError as err:
                self.send_json(err.code, {"error": "Thumbnail not available."})
                return
            except Exception:
                self.send_json(HTTPStatus.BAD_GATEWAY, {"error": "Thumbnail fetch failed."})
                return

            with _THUMB_CACHE_LOCK:
                if len(_THUMB_CACHE) >= THUMB_CACHE_MAX:
                    first_key = next(iter(_THUMB_CACHE))
                    _THUMB_CACHE.pop(first_key, None)
                _THUMB_CACHE[raw_url] = (ctype, data)
        else:
            ctype, data = cached

        try:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "public, max-age=3600")
            self.end_headers()
            self._write_safe(data)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            self.close_connection = True

    def _serve_hls_remux_preview(self, entry: dict[str, Any]) -> None:
        ffmpeg_bin = find_ffmpeg()
        if not ffmpeg_bin:
            self.send_json(HTTPStatus.BAD_GATEWAY, {"error": "FFmpeg is required for HLS preview streams."})
            return
        ua = entry["headers"].get("User-Agent", "Mozilla/5.0")
        cmd = [
            ffmpeg_bin,
            "-loglevel",
            "error",
            "-user_agent",
            ua,
            "-i",
            entry["url"],
            "-c",
            "copy",
            "-movflags",
            "frag_keyframe+empty_moov+default_base_moof",
            "-f",
            "mp4",
            "pipe:1",
        ]
        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            shell=False,
            creationflags=CREATE_NO_WINDOW,
        )
        try:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "video/mp4")
            self.send_header("Accept-Ranges", "none")
            self.send_header("Connection", "close")
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.close_connection = True
            assert proc.stdout is not None
            while True:
                chunk = proc.stdout.read(131072)
                if not chunk:
                    break
                record_usage("preview", rx=len(chunk))
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            self.close_connection = True
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=2)
                except Exception:
                    proc.kill()
            record_usage("preview", count=1)

    def _serve_preview_stream(
        self,
        source: str,
        video_id: str,
        mode: str = "hover",
        preferred_quality: str = "240p",
        track: str = "video",
    ) -> None:
        safe_mode = "watch" if mode == "watch" else "hover"
        range_header = self.headers.get("Range")

        for attempt in range(2):
            try:
                entry = resolve_preview_stream(
                    source,
                    video_id,
                    mode=safe_mode,
                    preferred_quality=preferred_quality,
                    force_refresh=(attempt > 0),
                )
            except Exception as err:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": str(err)})
                return

            if track == "audio":
                audio_obj = entry.get("audio")
                if not audio_obj:
                    self.send_json(HTTPStatus.NOT_FOUND, {"error": "No separate audio track."})
                    return
                target_url = audio_obj["url"]
                req_headers = dict(audio_obj["headers"])
                default_ctype = audio_obj["contentType"]
            else:
                if entry.get("isHls"):
                    self._serve_hls_remux_preview(entry)
                    return
                target_url = entry["url"]
                req_headers = dict(entry["headers"])
                default_ctype = entry["contentType"]

            if range_header:
                req_headers["Range"] = range_header

            req = urllib.request.Request(target_url, headers=req_headers)
            try:
                upstream = urllib.request.urlopen(req, timeout=20)
            except urllib.error.HTTPError as err:
                if err.code in {403, 410} and attempt == 0:
                    evict_preview_cache(entry["cacheKey"])
                    continue
                if err.code == 416:
                    try:
                        self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                        self.send_header("Content-Length", "0")
                        self.end_headers()
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                        self.close_connection = True
                    return
                self.send_json(HTTPStatus.BAD_GATEWAY, {"error": f"Preview stream failed ({err.code})."})
                return
            except Exception:
                self.send_json(HTTPStatus.BAD_GATEWAY, {"error": "Unable to stream preview."})
                return

            try:
                with upstream:
                    upstream_status = getattr(upstream, "status", 200) or 200
                    content_type = upstream.headers.get("Content-Type") or default_ctype
                    content_length = upstream.headers.get("Content-Length")
                    content_range = upstream.headers.get("Content-Range")
                    accept_ranges = upstream.headers.get("Accept-Ranges") or "bytes"

                    self.send_response(upstream_status)
                    self.send_header("Content-Type", content_type)
                    self.send_header("Accept-Ranges", accept_ranges)
                    if content_length:
                        self.send_header("Content-Length", content_length)
                    else:
                        self.send_header("Connection", "close")
                        self.close_connection = True
                    if content_range:
                        self.send_header("Content-Range", content_range)
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()

                    while True:
                        chunk = upstream.read(131072)
                        if not chunk:
                            break
                        record_usage("preview", rx=len(chunk))
                        self.wfile.write(chunk)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                self.close_connection = True
            finally:
                record_usage(
                    "preview",
                    tx=len(target_url.encode("utf-8")),
                    count=1 if (not range_header or range_header == "bytes=0-") and track == "video" else 0,
                )
            return

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path
        query_params = urllib.parse.parse_qs(parsed.query)

        if route == "/api/health":
            self.send_json(
                HTTPStatus.OK,
                {
                    "ok": True,
                    "runtime": "python",
                    "ytDlpAvailable": is_yt_dlp_ready(),
                    "ffmpegAvailable": find_ffmpeg() is not None,
                    "settings": get_settings(),
                },
            )
            return

        if route == "/api/settings":
            self.send_json(HTTPStatus.OK, get_settings())
            return

        if route == "/api/env":
            live_src = ""
            if LIVE_SOURCE_FILE.is_file():
                try:
                    live_src = LIVE_SOURCE_FILE.read_text(encoding="utf-8").strip()
                except OSError:
                    pass
            self.send_json(
                HTTPStatus.OK,
                {
                    "desktop": os.environ.get("VELORIP_NO_GUI") != "1",
                    "isFrozen": IS_FROZEN,
                    "packageDir": str(PACKAGE_DIR),
                    "staticDir": str(STATIC_DIR),
                    "rootDir": str(ROOT_DIR),
                    "dataDir": str(DATA_DIR),
                    "libraryDir": str(LIBRARY_DIR),
                    "liveSourcePath": live_src,
                },
            )
            return

        if route == "/api/usage":
            self.send_json(HTTPStatus.OK, get_usage_summary())
            return

        if route == "/api/library":
            self.send_json(HTTPStatus.OK, {"items": list_library_items()})
            return

        lib_file_match = re.match(r"^/api/library/([0-9a-f-]+)/file$", route)
        if lib_file_match:
            item_id = lib_file_match.group(1)
            info = get_library_file_info(item_id)
            if not info:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "Offline file is not available."})
                return
            is_inline = query_params.get("inline", ["0"])[0] == "1"
            self._serve_local_media_file(info["path"], info["fileName"], info["format"], is_inline)
            return

        if route == "/api/suggest":
            q = (query_params.get("q") or [""])[0]
            suggestions = fetch_suggestions(q)
            self.send_json(HTTPStatus.OK, {"query": q, "engine": "youtube", "suggestions": suggestions})
            return

        if route == "/api/thumb":
            raw_u = (query_params.get("u") or [""])[0]
            self._serve_thumbnail_proxy(raw_u)
            return

        events_match = re.match(r"^/api/downloads/([0-9a-f-]+)/events$", route)
        if events_match:
            job_id = events_match.group(1)
            with JOBS_LOCK:
                job = JOBS.get(job_id)
            if not job:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": "Download job not found."})
                return

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache, no-transform")
            self.send_header("Connection", "keep-alive")
            self.end_headers()

            q_stream: queue.Queue[dict[str, Any] | None] = queue.Queue()
            with job.lock:
                initial = job.snapshot()
                terminal = initial["status"] in {"ready", "failed", "canceled"}
                if not terminal:
                    job.listeners.append(q_stream)

            try:
                self.wfile.write(f"data: {json.dumps(initial)}\n\n".encode("utf-8"))
                self.wfile.flush()
                if terminal:
                    return
                while True:
                    try:
                        item = q_stream.get(timeout=15)
                        if item is None:
                            break
                        self.wfile.write(f"data: {json.dumps(item)}\n\n".encode("utf-8"))
                        self.wfile.flush()
                    except queue.Empty:
                        self.wfile.write(b": keepalive\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                self.close_connection = True
            finally:
                with job.lock:
                    if q_stream in job.listeners:
                        job.listeners.remove(q_stream)
                self.close_connection = True
            return

        file_match = re.match(r"^/api/downloads/([0-9a-f-]+)/file$", route)
        if file_match:
            job_id = file_match.group(1)
            with JOBS_LOCK:
                job = JOBS.get(job_id)
            if job and job.status == "ready" and job.output_path and job.output_path.exists():
                safe_path = assert_inside_dir(LIBRARY_DIR, job.output_path)
                is_inline = query_params.get("inline", ["0"])[0] == "1"
                self._serve_local_media_file(safe_path, job.file_name or safe_path.name, job.format, is_inline)
                return
            info = get_library_file_info(job_id)
            if info:
                is_inline = query_params.get("inline", ["0"])[0] == "1"
                self._serve_local_media_file(info["path"], info["fileName"], info["format"], is_inline)
                return
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "File is not available."})
            return

        preview_info_match = re.match(r"^/api/preview/(?:youtube/)?([A-Za-z0-9_-]{11})/info$", route)
        if preview_info_match:
            source = "youtube"
            video_id = preview_info_match.group(1)
            mode = "watch" if query_params.get("mode", ["hover"])[0] == "watch" else "hover"
            settings = get_settings()
            pref_q = query_params.get("q", [str(settings.get("previewQuality") or "240p")])[0]
            try:
                entry = resolve_preview_stream(source, video_id, mode=mode, preferred_quality=pref_q)
                payload = {
                    "source": entry["source"],
                    "videoId": entry["videoId"],
                    "mode": entry["mode"],
                    "quality": entry["quality"],
                    "availableQualities": entry.get("availableQualities") or [entry["quality"]],
                    "hasMuxedAudio": entry["hasMuxedAudio"],
                    "hasAudio": entry["hasAudio"],
                    "width": entry["width"],
                    "height": entry["height"],
                    "streamUrl": f"/api/preview/{source}/{video_id}/stream?mode={mode}&q={urllib.parse.quote(pref_q)}",
                    "audioUrl": f"/api/preview/{source}/{video_id}/audio?mode={mode}&q={urllib.parse.quote(pref_q)}"
                    if entry.get("audio")
                    else None,
                }
                self.send_json(HTTPStatus.OK, payload)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                self.close_connection = True
            except Exception as err:
                self.send_json(HTTPStatus.NOT_FOUND, {"error": str(err)})
            return

        preview_stream_match = re.match(
            r"^/api/preview/(?:youtube/)?([A-Za-z0-9_-]{11})/(stream|audio)$", route
        )
        if preview_stream_match:
            source = "youtube"
            video_id = preview_stream_match.group(1)
            track = "audio" if preview_stream_match.group(2) == "audio" else "video"
            mode = "watch" if query_params.get("mode", ["hover"])[0] == "watch" else "hover"
            settings = get_settings()
            pref_q = query_params.get("q", [str(settings.get("previewQuality") or "240p")])[0]
            self._serve_preview_stream(source, video_id, mode=mode, preferred_quality=pref_q, track=track)
            return

        self.serve_static(route)

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path

        if route == "/api/settings":
            try:
                body = self.read_json_body()
                updated = update_settings(body)
                self.send_json(HTTPStatus.OK, updated)
            except Exception as err:
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
            return

        if route == "/api/search":
            try:
                body = self.read_json_body()
                raw_query = body.get("query")
                if not isinstance(raw_query, str) or not raw_query.strip():
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Enter something to search."})
                    return
                settings = get_settings()
                default_limit = safe_int(settings.get("searchPageSize"), 6) or 6
                limit = safe_int(body.get("limit"), default_limit) or default_limit
                offset = max(0, safe_int(body.get("offset"), 0))
                compact_thumbs = settings.get("thumbnailMode", "compact") != "normal"
                result = search_media(raw_query, limit=limit, offset=offset, compact_thumbs=compact_thumbs)
                self.send_json(HTTPStatus.OK, result)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                self.close_connection = True
            except Exception as err:
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
            return

        if route == "/api/inspect":
            try:
                body = self.read_json_body()
                raw_input = body.get("input")
                if not isinstance(raw_input, str) or not raw_input.strip():
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Paste a YouTube link."})
                    return
                prefer_playlist = body.get("preferPlaylist") is True
                result = inspect_input(raw_input, prefer_playlist)
                self.send_json(HTTPStatus.OK, result)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                self.close_connection = True
            except Exception as err:
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
            return

        if route == "/api/downloads":
            try:
                body = self.read_json_body()
                url = body.get("url")
                fmt = body.get("format")
                quality = body.get("quality")
                title = body.get("title") or ""
                channel = body.get("channel") or ""
                thumbnail = body.get("thumbnail") or ""
                duration = safe_int(body.get("duration"), 0)

                if not isinstance(url, str) or not isinstance(fmt, str) or not isinstance(quality, str):
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Missing required download parameters."})
                    return

                parsed_url = validate_media_url(url)
                if not parsed_url or not parsed_url.get("videoId"):
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "A valid YouTube video URL is required."})
                    return
                if fmt not in ALLOWED_FORMATS:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Unsupported format."})
                    return
                if fmt == "mp4" and quality not in ALLOWED_VIDEO_QUALITIES:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Unsupported video quality."})
                    return
                if fmt in {"mp3", "m4a"} and quality not in ALLOWED_AUDIO_QUALITIES:
                    self.send_json(HTTPStatus.BAD_REQUEST, {"error": "Unsupported audio quality."})
                    return

                with JOBS_LOCK:
                    active = sum(
                        1 for j in JOBS.values()
                        if j.status in {"resolving", "downloading", "converting"}
                    )
                    if active >= MAX_ACTIVE_JOBS:
                        self.send_json(HTTPStatus.TOO_MANY_REQUESTS, {"error": "Too many active downloads."})
                        return

                    job_id = str(uuid.uuid4())
                    job = DownloadJob(
                        job_id=job_id,
                        source=parsed_url["source"],
                        video_id=parsed_url["videoId"],
                        canonical_url=parsed_url["canonicalUrl"],
                        title=title if isinstance(title, str) and title.strip() else parsed_url["videoId"],
                        channel=channel if isinstance(channel, str) and channel.strip() else parsed_url["source"].title(),
                        thumbnail=thumbnail if isinstance(thumbnail, str) else "",
                        duration=duration,
                        fmt=fmt,
                        quality=quality,
                    )
                    JOBS[job_id] = job

                threading.Thread(target=run_job_thread, args=(job,), daemon=True).start()
                self.send_json(HTTPStatus.CREATED, job.snapshot())
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                self.close_connection = True
            except Exception as err:
                self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(err)})
            return

        self.send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."})

    def do_DELETE(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/usage":
            reset_usage()
            self.send_json(HTTPStatus.OK, get_usage_summary())
            return

        if parsed.path == "/api/library":
            clear_library()
            self.send_json(HTTPStatus.OK, {"cleared": True})
            return

        lib_match = re.match(r"^/api/library/([0-9a-f-]+)$", parsed.path)
        if lib_match:
            removed = delete_library_item(lib_match.group(1))
            self.send_json(HTTPStatus.OK, {"removed": removed})
            return

        match = re.match(r"^/api/downloads/([0-9a-f-]+)$", parsed.path)
        if not match:
            self.send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."})
            return

        job_id = match.group(1)
        with JOBS_LOCK:
            job = JOBS.get(job_id)
        if not job:
            self.send_json(HTTPStatus.OK, {"canceled": False})
            return

        job.status = "canceled"
        job.speed_text = ""
        job.eta_text = ""
        job.finished_at = time.time()
        if job.process and job.process.poll() is None:
            job.process.terminate()
        job.broadcast()
        cleanup_dir(job.work_dir)
        self.send_json(HTTPStatus.OK, {"canceled": True})


class VeloRipServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def handle_error(self, request: Any, client_address: Any) -> None:
        exc = sys.exc_info()[1]
        if isinstance(exc, (BrokenPipeError, ConnectionResetError, ConnectionAbortedError)):
            return
        super().handle_error(request, client_address)


def _create_server_with_fallback() -> VeloRipServer:
    for candidate_port in [PORT, *range(PORT + 1, PORT + 11), 0]:
        try:
            return VeloRipServer((HOST, candidate_port), VeloRipHandler)
        except OSError:
            continue
    return VeloRipServer((HOST, 0), VeloRipHandler)


def main() -> None:
    init_db()
    threading.Thread(target=warm_yt_dlp, daemon=True).start()
    if not is_yt_dlp_ready():
        try:
            find_yt_dlp()
        except Exception as err:
            print(f"Warning: {err}")

    threading.Thread(target=gc_loop, daemon=True).start()
    server = _create_server_with_fallback()
    actual_port = server.server_address[1]
    url = f"http://{HOST}:{actual_port}"

    shutdown_once = threading.Event()

    def _shutdown() -> None:
        if shutdown_once.is_set():
            return
        shutdown_once.set()
        terminate_all_jobs()
        threading.Thread(target=server.shutdown, daemon=True).start()

    if os.environ.get("VELORIP_NO_GUI") != "1":
        server_thread = threading.Thread(target=server.serve_forever, daemon=True)
        server_thread.start()
        try:
            from .desktop import launch_desktop_window

            if launch_desktop_window(url, on_close=_shutdown):
                _shutdown()
                server.server_close()
                return
        except Exception as err:
            print(f"Desktop window unavailable, falling back to browser: {err}")

    print(f"VeloRip running at {url}")
    print("Press Ctrl+C to stop.")

    if os.environ.get("NO_BROWSER") != "1":
        threading.Timer(0.5, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down VeloRip...")
        _shutdown()
        server.server_close()
