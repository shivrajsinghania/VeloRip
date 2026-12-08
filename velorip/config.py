"""Configuration, paths, and validation constants for VeloRip."""

from __future__ import annotations

import os
import re
import tempfile
from pathlib import Path

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8000"))

PACKAGE_DIR = Path(__file__).resolve().parent
ROOT_DIR = PACKAGE_DIR.parent
STATIC_DIR = PACKAGE_DIR / "static"
METER_FILE = PACKAGE_DIR / "meter.py"

DATA_DIR = ROOT_DIR / "data"
DATA_DIR.mkdir(parents=True, exist_ok=True)

LIBRARY_DIR = DATA_DIR / "library"
LIBRARY_DIR.mkdir(parents=True, exist_ok=True)

DB_PATH = DATA_DIR / "velorip.db"
LEGACY_USAGE_FILE = ROOT_DIR / "python_app" / "velorip_usage.json"

WORK_ROOT = Path(tempfile.gettempdir()) / "velorip-work"
WORK_ROOT.mkdir(parents=True, exist_ok=True)

ALLOWED_YOUTUBE_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
}
ALLOWED_DAILYMOTION_HOSTS = {
    "dailymotion.com",
    "www.dailymotion.com",
    "touch.dailymotion.com",
    "dai.ly",
}
ALLOWED_THUMB_HOSTS = {
    "i.ytimg.com",
    "i9.ytimg.com",
    "yt3.ggpht.com",
    "www.dailymotion.com",
}

YOUTUBE_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
DAILYMOTION_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9]{5,16}$")
PLAYLIST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{5,128}$")

PROGRESS_RE = re.compile(
    r"^\[download\]\s+(\d+(?:\.\d+)?)%(?:\s+of\s+~?([\d.]+\s*[A-Za-z]+))?(?:\s+at\s+([^\s]+))?(?:\s+ETA\s+([^\s]+))?"
)

ALLOWED_FORMATS = {"mp4", "mp3", "m4a"}
ALLOWED_VIDEO_QUALITIES = {"2160p", "1440p", "1080p", "720p", "480p", "360p", "240p", "best"}
ALLOWED_AUDIO_QUALITIES = {"320k", "192k", "128k"}
ALLOWED_PREVIEW_QUALITIES = {"144p", "240p", "360p", "480p"}
ALLOWED_SEARCH_ENGINES = {"youtube", "dailymotion"}

MAX_ACTIVE_JOBS = 12
JOB_TTL_SECONDS = 20 * 60
PREVIEW_CACHE_TTL_SECONDS = 10 * 60
SUGGEST_CACHE_TTL_SECONDS = 60
INSPECT_CACHE_TTL_SECONDS = 5 * 60
MAX_SEARCH_RESULTS = 48
THUMB_CACHE_MAX = 250

USAGE_CATEGORIES = ("download", "preview", "search", "navigation")

DEFAULT_SETTINGS: dict[str, object] = {
    "previewQuality": "240p",
    "autoPreviewOnHover": False,
    "searchEngine": "youtube",
    "defaultPresetId": "mp4-1080p",
    "maxConcurrent": 3,
    "theme": "dark",
}


def is_allowed_thumb_host(host: str) -> bool:
    h = host.lower()
    return h in ALLOWED_THUMB_HOSTS or h == "dmcdn.net" or h.endswith(".dmcdn.net")
