# -*- mode: python ; coding: utf-8 -*-
"""Lightweight PyInstaller spec for VeloRip Desktop App (editable velorip source + Inno Setup ready)."""

from PyInstaller.utils.hooks import collect_all, collect_submodules

block_cipher = None

yt_dlp_hidden = collect_submodules("yt_dlp")
wv_datas, wv_bins, wv_hidden = collect_all("webview")
clr_datas, clr_bins, clr_hidden = collect_all("clr_loader")
pn_datas, pn_bins, pn_hidden = collect_all("pythonnet")

# Exclude heavy unrelated libraries that may be installed globally on the PC.
EXCLUDED_MODULES = [
    "tkinter",
    "_tkinter",
    "tcl",
    "tk",
    "matplotlib",
    "numpy",
    "pandas",
    "scipy",
    "PIL",
    "Pillow",
    "cv2",
    "torch",
    "torchvision",
    "torchaudio",
    "tensorflow",
    "keras",
    "sklearn",
    "scikit-learn",
    "PyQt5",
    "PyQt6",
    "PySide2",
    "PySide6",
    "wx",
    "IPython",
    "jupyter",
    "notebook",
    "ipykernel",
    "pytest",
    "pydoc",
    "doctest",
    "lib2to3",
    "playwright",
    "selenium",
    "fastapi",
    "uvicorn",
    "starlette",
    "flask",
    "django",
    "sqlalchemy",
    "pydantic",
    "aiohttp",
    "httpx",
    "openpyxl",
    "lxml",
    "bs4",
]

a = Analysis(
    ["app.py"],
    pathex=["."],
    binaries=[*wv_bins, *clr_bins, *pn_bins],
    datas=[
        ("velorip", "velorip"),
        *wv_datas,
        *clr_datas,
        *pn_datas,
    ],
    hiddenimports=[
        "velorip",
        "velorip.meter",
        "velorip.desktop",
        "velorip.server",
        "velorip.providers",
        "velorip.downloader",
        "velorip.db",
        "velorip.config",
        "bottle",
        "proxy_tools",
        "imageio_ffmpeg",
        *yt_dlp_hidden,
        *wv_hidden,
        *clr_hidden,
        *pn_hidden,
    ],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=EXCLUDED_MODULES,
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

# Keep `velorip` editable as plain .py/static files on disk instead of freezing inside PYZ.
a.pure = [
    entry
    for entry in a.pure
    if entry[0] != "velorip" and not entry[0].startswith("velorip.")
]

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="VeloRip",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=False,
    disable_windowed_traceback=False,
    icon="velorip/static/VeloRip.ico",
)

coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name="VeloRip",
)
