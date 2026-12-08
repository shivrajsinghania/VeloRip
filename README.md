# VeloRip

Local YouTube and Dailymotion search, low-data previewer, media downloader, and offline playback library powered by Python, `yt-dlp`, SQLite, and FFmpeg.

## Features

- **Dual-Engine Search (YouTube & Dailymotion)**:
  - YouTube search by default with an instant engine switcher (`YouTube` / `Dailymotion`) right next to the search button.
  - Live fuzzy autocomplete combining local history with live suggestions, plus debounced auto-search as you type.
  - Direct URL pasting works seamlessly for both YouTube (`youtube.com`, `youtu.be`, `shorts`, playlists) and Dailymotion (`dailymotion.com`, `dai.ly`, playlists).
- **Data-Saver Previews with Audio & Fullscreen**:
  - Watch previews default to **240p** (falling back to 360p when unavailable) and automatically pair separate audio when a stream isn't muxed, so you can always **watch and hear** before downloading.
  - Dedicated **Fullscreen** support in both online previews and offline media playback.
  - Optional hover auto-preview (disabled by default to conserve mobile hotspot data) configurable in the **Settings** tab.
- **Offline Library & Transfers**:
  - Completed downloads are stored locally in `data/library/` and indexed in SQLite (`data/velorip.db`) + browser `IndexedDB` so you can watch videos or listen to audio **offline without internet** in **History & Offline**.
  - Multi-concurrent transfer queue with real-time Server-Sent Events (SSE) progress, speed, ETA, and exact file sizes.
- **Real Data Usage Tracker**:
  - Topbar `Data Today` pill and breakdown modal track actual network bytes transferred (`Downloading`, `Previews`, `Searching`, and `Navigating`) across **Today** and **Older Days**, persisted in SQLite (`data/velorip.db`).

## Quick Start

1. **Python 3.9+** is required.
2. **Install dependencies**:
   ```bash
   pip install -r requirements.txt
   ```
   Optional (recommended for 480p–4K MP4 muxing, HLS preview remuxing, and MP3 conversion):
   ```bash
   pip install imageio-ffmpeg
   ```
3. **Run VeloRip**:
   Double-click `VeloRip.bat` on Windows, or run:
   ```bash
   python app.py
   ```
   VeloRip starts locally at `http://127.0.0.1:8000` and opens in your default browser.

## Project Structure

```text
├── app.py                  # Single entry point
├── VeloRip.bat             # Windows launcher
├── requirements.txt        # Python dependencies
├── README.md               # User & setup documentation
├── ARCHITECTURE.md         # System design & module responsibilities
└── velorip/
    ├── config.py           # Paths, host/format allowlists, defaults
    ├── db.py               # SQLite WAL persistence (usage, settings, offline library)
    ├── providers.py        # YouTube & Dailymotion URL parsing, search, suggest, inspect, preview
    ├── downloader.py       # Download queue workers, yt-dlp args, FFmpeg muxing, library move
    ├── meter.py            # Subprocess yt-dlp socket byte meter
    ├── server.py           # ThreadingHTTPServer REST/SSE/range-proxy handlers
    └── static/             # Vanilla HTML/CSS + ES module frontend
        ├── index.html
        ├── styles.css
        └── js/
            ├── main.js
            ├── state.js
            ├── api.js
            ├── ui.js
            ├── search.js
            └── downloads.js
```

## Configuration

- `HOST`: Bind address (default `127.0.0.1`)
- `PORT`: HTTP port (default `8000`)
- `NO_BROWSER=1`: Skip auto-opening the browser on startup
