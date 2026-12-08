# VeloRip Architecture

VeloRip is a local-first web application built with zero Node.js runtime or frontend build tools. A Python `ThreadingHTTPServer` serves a modular ES6 Vanilla JS UI and coordinates `yt-dlp`, `FFmpeg`, HTTP range proxies, and SQLite persistence.

## System Overview

```text
Browser (ES Modules + IndexedDB)
   │
   ├── GET / POST / DELETE /api/*   ──► velorip/server.py (VeloRipHandler)
   │                                       ├── velorip/db.py        (SQLite WAL: data/velorip.db)
   │                                       ├── velorip/providers.py (YouTube & Dailymotion search/inspect/preview)
   │                                       └── velorip/downloader.py (Queue workers -> data/library/)
   │
   ├── GET /api/downloads/<id>/events ──► SSE live progress stream
   └── GET /api/preview/.../stream    ──► Range proxy / HLS FFmpeg copy-remux -> browser <video>/<audio>
```

## Backend Modules (`velorip/`)

- **`app.py` (root)**: Single entry point calling `velorip.server.main()`.
- **`velorip/config.py`**: Centralizes workspace/data paths (`data/velorip.db`, `data/library/`), URL host allowlists for YouTube, Dailymotion, and thumbnail CDNs, format/quality constraints, and default Data Saver settings (`previewQuality: "240p"`, `autoPreviewOnHover: false`).
- **`velorip/db.py`**: Thread-safe SQLite database in WAL mode storing:
  - `usage_daily`: Daily byte counts (`rx`, `tx`, `count`) partitioned by `download`, `preview`, `search`, and `navigation`.
  - `settings`: Persisted user preferences (`previewQuality`, `autoPreviewOnHover`, `searchEngine`, `defaultPresetId`, `maxConcurrent`, `theme`).
  - `library_items`: Metadata and confined local file paths for downloaded media playable offline.
- **`velorip/meter.py`**: Lightweight subprocess wrapper around `yt_dlp` that hooks `socket.SocketIO.readinto` and `http.client.HTTPConnection.send` to emit real-time `VR_NET_DELTA:<rx>:<tx>` records on `stderr` without perturbing JSON `stdout`.
- **`velorip/providers.py`**:
  - `validate_media_url`: Parses and canonicalizes YouTube and Dailymotion video/playlist URLs.
  - `search_media`: Runs `ytsearch` for YouTube and uses the Dailymotion public REST API (with `dmsearch` fallback) for low-bandwidth Dailymotion search.
  - `fetch_suggestions`: Fetches autocomplete queries from YouTube Suggest / Dailymotion API with a 60s cache.
  - `pick_preview_streams` & `resolve_preview_stream`: Selects streams matching the configured preview quality (`240p` default, `360p` fallback). In `watch` mode, pairs a low-bitrate separate audio stream whenever a progressive muxed stream is unavailable so every preview has audio.
- **`velorip/downloader.py`**: Manages `DownloadJob` threads, parses `[download]` / `[Merger]` progress and `VR_NET_DELTA` bytes, moves completed files from temp staging into `data/library/`, and registers them in `library_items`.
- **`velorip/server.py`**: Routes REST endpoints, SSE job streams, HTTP `206 Partial Content` byte-range serving for offline library playback and direct preview proxies, FFmpeg copy-remuxing for HLS previews, and SSRF-restricted thumbnail caching (`/api/thumb`).

## Frontend Modules (`velorip/static/js/`)

The frontend uses native ES modules with a strict acyclic dependency graph:

1. **`state.js`**: Shared reactive state, IndexedDB (`velorip-client-db`) + `localStorage` persistence, and formatting utilities.
2. **`api.js`**: Fetch wrappers for usage, settings, and offline library synchronization.
3. **`ui.js`**: Modals and media players, including synchronized `<video>` + `<audio>` playback when separate tracks are served, Fullscreen support, offline playback, and the Real Data Usage breakdown modal.
4. **`search.js`**: Fuzzy scorer, autocomplete dropdown, dual-engine search rendering, format inspector, and gated hover preview (`preload="metadata"`).
5. **`downloads.js`**: Transfers queue view, History & Offline Library view, and Settings view.
6. **`main.js`**: Application bootstrap, tab/mode routing, engine switcher pill synchronization, and periodic usage refresh.

## Security & Reliability Boundaries

- **Path confinement**: `assert_inside_dir` verifies static assets, staging folders, and offline library paths stay inside their designated roots.
- **Host allowlisting**: URL validation and thumbnail proxying only permit recognized YouTube, Dailymotion, and CDN hosts.
- **Data-saver defaults**: Hover preview is off by default, preview video defaults to 240p, HTML5 `<video>` uses `preload="metadata"`, and search/inspect/thumbnail results are cached in memory to avoid redundant network transfers.
