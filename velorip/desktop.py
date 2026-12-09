"""Native desktop window integration via pywebview (Edge WebView2) and JS bridge."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Callable

from .config import DATA_DIR, IS_FROZEN, LIBRARY_DIR, LIVE_SOURCE_FILE, PACKAGE_DIR, ROOT_DIR, STATIC_DIR, WEBVIEW_DATA_DIR
from .db import get_library_file_info
from .downloader import JOBS, JOBS_LOCK


def _resolve_local_item_path(item_id: str, is_library: bool) -> tuple[Path | None, str]:
    if not is_library:
        with JOBS_LOCK:
            job = JOBS.get(item_id)
            if job and job.status == "ready" and job.output_path and job.output_path.is_file():
                return job.output_path, job.file_name or job.output_path.name
    info = get_library_file_info(item_id)
    if info and info["path"].is_file():
        return info["path"], info["fileName"]
    return None, ""


def _read_live_source_path() -> str:
    if LIVE_SOURCE_FILE.is_file():
        try:
            return LIVE_SOURCE_FILE.read_text(encoding="utf-8").strip()
        except OSError:
            pass
    return ""


class DesktopBridge:
    """Exposed to frontend JS as `window.pywebview.api`."""

    def __init__(self, on_restart: Callable[[], None] | None = None) -> None:
        self._window: Any = None
        self._is_fullscreen = False
        self._on_restart = on_restart

    def attach_window(self, window: Any) -> None:
        self._window = window

    def get_env_info(self) -> dict[str, Any]:
        return {
            "desktop": True,
            "isFrozen": IS_FROZEN,
            "packageDir": str(PACKAGE_DIR),
            "staticDir": str(STATIC_DIR),
            "rootDir": str(ROOT_DIR),
            "dataDir": str(DATA_DIR),
            "libraryDir": str(LIBRARY_DIR),
            "liveSourcePath": _read_live_source_path(),
        }

    def set_fullscreen(self, enabled: bool) -> bool:
        if not self._window:
            return False
        want = bool(enabled)
        if want != self._is_fullscreen:
            try:
                self._window.toggle_fullscreen()
                self._is_fullscreen = want
            except Exception:
                pass
        return self._is_fullscreen

    def toggle_fullscreen(self) -> bool:
        return self.set_fullscreen(not self._is_fullscreen)

    def minimize_window(self) -> None:
        if self._window:
            try:
                self._window.minimize()
            except Exception:
                pass

    def save_file_as(self, item_id: str, suggested_name: str = "", is_library: bool = True) -> dict[str, Any]:
        import webview  # type: ignore[import-not-found]

        src_path, default_name = _resolve_local_item_path(item_id, is_library)
        if not src_path:
            return {"ok": False, "error": "Offline file is not available."}
        if not self._window:
            return {"ok": False, "error": "Desktop window is not ready."}

        filename = suggested_name or default_name or src_path.name
        downloads_dir = str(Path.home() / "Downloads")
        result = self._window.create_file_dialog(
            webview.SAVE_DIALOG,
            directory=downloads_dir,
            save_filename=filename,
        )
        if not result:
            return {"ok": False, "canceled": True}

        dest = Path(result[0] if isinstance(result, (list, tuple)) else result)
        try:
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(str(src_path), str(dest))
            return {"ok": True, "path": str(dest)}
        except Exception as err:
            return {"ok": False, "error": str(err)}

    def reveal_file(self, item_id: str, is_library: bool = True) -> dict[str, Any]:
        src_path, _ = _resolve_local_item_path(item_id, is_library)
        if not src_path:
            return {"ok": False, "error": "File not found on disk."}
        try:
            if sys.platform == "win32":
                subprocess.Popen(["explorer", "/select,", str(src_path)], shell=False)
            else:
                os.startfile(str(src_path.parent))  # type: ignore[attr-defined]
            return {"ok": True, "path": str(src_path)}
        except Exception as err:
            return {"ok": False, "error": str(err)}

    def open_folder(self, which: str = "library") -> dict[str, Any]:
        target_map = {
            "library": LIBRARY_DIR,
            "package": PACKAGE_DIR,
            "static": STATIC_DIR,
            "data": DATA_DIR,
            "app": ROOT_DIR,
        }
        target = target_map.get(which, LIBRARY_DIR)
        try:
            target.mkdir(parents=True, exist_ok=True)
            if sys.platform == "win32":
                os.startfile(str(target))  # type: ignore[attr-defined]
            return {"ok": True, "path": str(target)}
        except Exception as err:
            return {"ok": False, "error": str(err)}

    def pick_live_source_folder(self) -> dict[str, Any]:
        import webview  # type: ignore[import-not-found]

        if not self._window:
            return {"ok": False, "error": "Desktop window is not ready."}
        start_dir = _read_live_source_path() or str(ROOT_DIR)
        result = self._window.create_file_dialog(webview.FOLDER_DIALOG, directory=start_dir)
        if not result:
            return {"ok": False, "canceled": True}
        chosen = str(result[0] if isinstance(result, (list, tuple)) else result)
        return self.set_live_source_path(chosen)

    def set_live_source_path(self, raw_path: str) -> dict[str, Any]:
        clean = (raw_path or "").strip().strip('"')
        if not clean:
            try:
                if LIVE_SOURCE_FILE.is_file():
                    LIVE_SOURCE_FILE.unlink()
            except OSError:
                pass
            return {"ok": True, "liveSourcePath": ""}

        p = Path(clean).resolve()
        if not (p / "velorip" / "server.py").is_file():
            return {
                "ok": False,
                "error": "Selected folder must contain a 'velorip/server.py' package directory.",
            }
        LIVE_SOURCE_FILE.parent.mkdir(parents=True, exist_ok=True)
        LIVE_SOURCE_FILE.write_text(str(p), encoding="utf-8")
        return {"ok": True, "liveSourcePath": str(p)}

    def restart_app(self) -> dict[str, Any]:
        try:
            if self._on_restart:
                self._on_restart()
            if IS_FROZEN:
                cmd = [sys.executable, *sys.argv[1:]]
            else:
                cmd = [sys.executable, *sys.argv]
            subprocess.Popen(cmd, cwd=str(ROOT_DIR), shell=False)
            if self._window:
                self._window.destroy()
            return {"ok": True}
        except Exception as err:
            return {"ok": False, "error": str(err)}


def launch_desktop_window(url: str, on_close: Callable[[], None]) -> bool:
    """Launch VeloRip inside a native WebView2 desktop window. Returns False if unavailable."""
    # Disable Edge WebView2 background throttling/occlusion so music never stops when minimized.
    existing_args = os.environ.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "").strip()
    media_flags = (
        "--disable-background-timer-throttling "
        "--disable-renderer-backgrounding "
        "--disable-backgrounding-occluded-windows "
        "--autoplay-policy=no-user-gesture-required"
    )
    if media_flags not in existing_args:
        os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = f"{existing_args} {media_flags}".strip()

    try:
        import webview  # type: ignore[import-not-found]
    except Exception:
        return False

    webview.settings["ALLOW_DOWNLOADS"] = True
    webview.settings["OPEN_EXTERNAL_LINKS_IN_BROWSER"] = True

    bridge = DesktopBridge(on_restart=on_close)
    icon_path = STATIC_DIR / "VeloRip.ico"

    window = webview.create_window(
        title="VeloRip",
        url=url,
        js_api=bridge,
        width=1280,
        height=820,
        min_size=(880, 600),
        maximized=True,
        background_color="#090b0e",
        text_select=True,
        resizable=True,
    )
    if window is None:
        return False

    bridge.attach_window(window)
    window.events.closed += on_close

    webview.start(
        private_mode=False,
        storage_path=str(WEBVIEW_DATA_DIR),
        icon=str(icon_path) if icon_path.is_file() else None,
    )
    return True
