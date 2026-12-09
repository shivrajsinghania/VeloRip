"""Configuration, paths, and validation constants for VeloRip."""

from __future__ import annotations

import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8000"))

IS_FROZEN = getattr(sys, "frozen", False)
PACKAGE_DIR = Path(__file__).resolve().parent

if IS_FROZEN:
    BUNDLE_DIR = Path(getattr(sys, "_MEIPASS", Path(sys.executable).resolve().parent))
    ROOT_DIR = Path(sys.executable).resolve().parent
    DATA_DIR = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local")) / "VeloRip" / "data"
else:
    BUNDLE_DIR = PACKAGE_DIR.parent
    ROOT_DIR = PACKAGE_DIR.parent
    DATA_DIR = ROOT_DIR / "data"

STATIC_DIR = PACKAGE_DIR / "static"
METER_FILE = PACKAGE_DIR / "meter.py"

DATA_DIR.mkdir(parents=True, exist_ok=True)

LIBRARY_DIR = DATA_DIR / "library"
LIBRARY_DIR.mkdir(parents=True, exist_ok=True)

WEBVIEW_DATA_DIR = DATA_DIR / "webview"
WEBVIEW_DATA_DIR.mkdir(parents=True, exist_ok=True)

LIVE_SOURCE_FILE = DATA_DIR / "live_source_path.txt"
DB_PATH = DATA_DIR / "velorip.db"
LEGACY_USAGE_FILE = ROOT_DIR / "python_app" / "velorip_usage.json"

WORK_ROOT = Path(tempfile.gettempdir()) / "velorip-work"
WORK_ROOT.mkdir(parents=True, exist_ok=True)

CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0) if sys.platform == "win32" else 0

ALLOWED_YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
}
ALLOWED_THUMB_HOSTS = {
    "i.ytimg.com",
    "i9.ytimg.com",
    "yt3.ggpht.com",
}

YOUTUBE_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
PLAYLIST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{5,128}$")

PROGRESS_RE = re.compile(
    r"^\[download\]\s+(\d+(?:\.\d+)?)%(?:\s+of\s+~?([\d.]+\s*[A-Za-z]+))?(?:\s+at\s+([^\s]+))?(?:\s+ETA\s+([^\s]+))?"
)

ALLOWED_FORMATS = {"mp4", "mp3", "m4a"}
ALLOWED_VIDEO_QUALITIES = {"2160p", "1440p", "1080p", "720p", "480p", "360p", "240p", "best"}
ALLOWED_AUDIO_QUALITIES = {"320k", "192k", "128k"}
ALLOWED_PREVIEW_QUALITIES = {"144p", "240p", "360p", "480p"}
ALLOWED_THUMBNAIL_MODES = {"normal", "compact", "off"}

MAX_ACTIVE_JOBS = 12
JOB_TTL_SECONDS = 20 * 60
PREVIEW_CACHE_TTL_SECONDS = 10 * 60
SUGGEST_CACHE_TTL_SECONDS = 60
INSPECT_CACHE_TTL_SECONDS = 5 * 60
RAW_INFO_CACHE_TTL_SECONDS = 8 * 60
MAX_SEARCH_RESULTS = 48
DEFAULT_SEARCH_PAGE_SIZE = 6
THUMB_CACHE_MAX = 250

USAGE_CATEGORIES = ("download", "preview", "search", "navigation")

DEFAULT_SETTINGS: dict[str, object] = {
    "previewQuality": "240p",
    "autoPreviewOnHover": False,
    "thumbnailMode": "compact",
    "searchPageSize": DEFAULT_SEARCH_PAGE_SIZE,
    "defaultPresetId": "mp4-1080p",
    "maxConcurrent": 3,
    "theme": "dark",
}


def is_allowed_thumb_host(host: str) -> bool:
    return host.lower() in ALLOWED_THUMB_HOSTS
