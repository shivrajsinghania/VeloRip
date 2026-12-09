"""
VeloRip — Local YouTube downloader, previewer, and offline media library.
Run `python app.py` or launch `VeloRip.exe`.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path


def _bootstrap_editable_source() -> None:
    """Prefer external/live `velorip` source folders over bundled copies so the built EXE stays editable."""
    is_frozen = getattr(sys, "frozen", False)
    if is_frozen:
        exe_dir = Path(sys.executable).resolve().parent
        bundle_dir = Path(getattr(sys, "_MEIPASS", exe_dir))
        data_dir = Path(os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local")) / "VeloRip" / "data"
    else:
        exe_dir = Path(__file__).resolve().parent
        bundle_dir = exe_dir
        data_dir = exe_dir / "data"

    extra_site = data_dir / "site_packages"
    if extra_site.is_dir():
        extra_str = str(extra_site)
        if extra_str not in sys.path:
            sys.path.insert(0, extra_str)

    candidates: list[Path] = []
    env_dev = os.environ.get("VELORIP_DEV_DIR", "").strip()
    if env_dev:
        candidates.append(Path(env_dev))

    live_file = data_dir / "live_source_path.txt"
    if live_file.is_file():
        try:
            saved = live_file.read_text(encoding="utf-8").strip().strip('"')
            if saved:
                candidates.append(Path(saved))
        except OSError:
            pass

    candidates.append(exe_dir)
    if bundle_dir != exe_dir:
        candidates.append(bundle_dir)

    for root in candidates:
        pkg_server = root / "velorip" / "server.py"
        if pkg_server.is_file():
            root_str = str(root.resolve())
            if root_str in sys.path:
                sys.path.remove(root_str)
            sys.path.insert(0, root_str)
            os.environ["VELORIP_ACTIVE_ROOT"] = root_str
            break


def _run() -> None:
    _bootstrap_editable_source()

    if len(sys.argv) >= 2 and sys.argv[1] == "--meter":
        from velorip.meter import main as meter_main

        sys.argv = [sys.argv[0], *sys.argv[2:]]
        raise SystemExit(meter_main())

    if "--browser" in sys.argv or "--no-gui" in sys.argv:
        os.environ["VELORIP_NO_GUI"] = "1"
        if "--no-browser" in sys.argv:
            os.environ["NO_BROWSER"] = "1"

    from velorip.server import main

    main()


if __name__ == "__main__":
    _run()
