"""SQLite persistent database for data usage, settings, and offline media library."""

from __future__ import annotations

import json
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any

from .config import (
    ALLOWED_PREVIEW_QUALITIES,
    ALLOWED_THUMBNAIL_MODES,
    DB_PATH,
    DEFAULT_SETTINGS,
    LEGACY_USAGE_FILE,
    LIBRARY_DIR,
    USAGE_CATEGORIES,
)

_DB_LOCK = threading.Lock()
_CONN: sqlite3.Connection | None = None


def _get_conn() -> sqlite3.Connection:
    global _CONN
    if _CONN is None:
        DB_PATH.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(DB_PATH), check_same_thread=False, timeout=15)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
        _CONN = conn
    return _CONN


def init_db() -> None:
    """Create tables if needed and migrate any legacy JSON usage file."""
    with _DB_LOCK:
        conn = _get_conn()
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS usage_daily (
                day TEXT NOT NULL,
                category TEXT NOT NULL,
                rx INTEGER NOT NULL DEFAULT 0,
                tx INTEGER NOT NULL DEFAULT 0,
                count INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (day, category)
            );
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS library_items (
                id TEXT PRIMARY KEY,
                source TEXT NOT NULL,
                video_id TEXT NOT NULL,
                url TEXT NOT NULL,
                title TEXT NOT NULL,
                channel TEXT NOT NULL,
                thumbnail TEXT NOT NULL DEFAULT '',
                duration INTEGER NOT NULL DEFAULT 0,
                format TEXT NOT NULL,
                quality TEXT NOT NULL,
                file_name TEXT NOT NULL,
                file_path TEXT NOT NULL,
                file_size_bytes INTEGER NOT NULL DEFAULT 0,
                downloaded_at TEXT NOT NULL
            );
            """
        )
        conn.commit()
        _migrate_legacy_usage_locked(conn)


def _migrate_legacy_usage_locked(conn: sqlite3.Connection) -> None:
    if not LEGACY_USAGE_FILE.is_file():
        return
    try:
        existing = conn.execute("SELECT COUNT(*) FROM usage_daily").fetchone()[0]
        if existing > 0:
            return
        raw = json.loads(LEGACY_USAGE_FILE.read_text(encoding="utf-8"))
        days = raw.get("days") if isinstance(raw, dict) else None
        if not isinstance(days, dict):
            return
        for day_key, cats in days.items():
            if not isinstance(day_key, str) or not isinstance(cats, dict):
                continue
            for cat in USAGE_CATEGORIES:
                c = cats.get(cat)
                if not isinstance(c, dict):
                    continue
                rx = max(0, int(c.get("rx") or 0))
                tx = max(0, int(c.get("tx") or 0))
                cnt = max(0, int(c.get("count") or 0))
                if rx or tx or cnt:
                    conn.execute(
                        """
                        INSERT INTO usage_daily (day, category, rx, tx, count)
                        VALUES (?, ?, ?, ?, ?)
                        ON CONFLICT(day, category) DO UPDATE SET
                            rx = rx + excluded.rx,
                            tx = tx + excluded.tx,
                            count = count + excluded.count
                        """,
                        (day_key, cat, rx, tx, cnt),
                    )
        conn.commit()
    except Exception:
        pass


def record_usage(category: str, rx: int = 0, tx: int = 0, count: int = 0) -> None:
    if category not in USAGE_CATEGORIES:
        category = "navigation"
    safe_rx = max(0, int(rx))
    safe_tx = max(0, int(tx))
    safe_count = max(0, int(count))
    if safe_rx == 0 and safe_tx == 0 and safe_count == 0:
        return
    day_key = time.strftime("%Y-%m-%d")
    with _DB_LOCK:
        conn = _get_conn()
        conn.execute(
            """
            INSERT INTO usage_daily (day, category, rx, tx, count)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(day, category) DO UPDATE SET
                rx = rx + excluded.rx,
                tx = tx + excluded.tx,
                count = count + excluded.count
            """,
            (day_key, category, safe_rx, safe_tx, safe_count),
        )
        conn.commit()


def _empty_day_map() -> dict[str, dict[str, int]]:
    return {cat: {"rx": 0, "tx": 0, "total": 0, "count": 0} for cat in USAGE_CATEGORIES}


def _summarize_day_map(cat_map: dict[str, dict[str, int]]) -> dict[str, Any]:
    rx_sum = sum(v["rx"] for v in cat_map.values())
    tx_sum = sum(v["tx"] for v in cat_map.values())
    cnt_sum = sum(v["count"] for v in cat_map.values())
    return {
        "rx": rx_sum,
        "tx": tx_sum,
        "total": rx_sum + tx_sum,
        "count": cnt_sum,
        "categories": cat_map,
    }


def get_usage_summary() -> dict[str, Any]:
    today_key = time.strftime("%Y-%m-%d")
    with _DB_LOCK:
        conn = _get_conn()
        rows = conn.execute("SELECT day, category, rx, tx, count FROM usage_daily ORDER BY day DESC").fetchall()

    days_data: dict[str, dict[str, dict[str, int]]] = {}
    for row in rows:
        day_key = row["day"]
        cat = row["category"]
        if cat not in USAGE_CATEGORIES:
            continue
        day_map = days_data.setdefault(day_key, _empty_day_map())
        rx = max(0, int(row["rx"]))
        tx = max(0, int(row["tx"]))
        cnt = max(0, int(row["count"]))
        day_map[cat] = {"rx": rx, "tx": tx, "total": rx + tx, "count": cnt}

    today_summary = _summarize_day_map(days_data.get(today_key) or _empty_day_map())
    all_agg = _empty_day_map()
    older_agg = _empty_day_map()
    older_days: list[dict[str, Any]] = []

    for day_key in sorted(days_data.keys(), reverse=True):
        day_map = days_data[day_key]
        for cat in USAGE_CATEGORIES:
            v = day_map[cat]
            all_agg[cat]["rx"] += v["rx"]
            all_agg[cat]["tx"] += v["tx"]
            all_agg[cat]["total"] += v["total"]
            all_agg[cat]["count"] += v["count"]
            if day_key != today_key:
                older_agg[cat]["rx"] += v["rx"]
                older_agg[cat]["tx"] += v["tx"]
                older_agg[cat]["total"] += v["total"]
                older_agg[cat]["count"] += v["count"]
        if day_key != today_key:
            ds = _summarize_day_map(day_map)
            if ds["total"] > 0 or ds["count"] > 0:
                older_days.append({"date": day_key, **ds})

    return {
        "todayKey": today_key,
        "today": today_summary,
        "olderTotal": _summarize_day_map(older_agg),
        "allTime": _summarize_day_map(all_agg),
        "olderDays": older_days,
    }


def reset_usage() -> None:
    with _DB_LOCK:
        conn = _get_conn()
        conn.execute("DELETE FROM usage_daily")
        conn.commit()


def get_settings() -> dict[str, Any]:
    out = dict(DEFAULT_SETTINGS)
    with _DB_LOCK:
        conn = _get_conn()
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
    for row in rows:
        try:
            out[row["key"]] = json.loads(row["value"])
        except Exception:
            pass
    return out


def update_settings(patch: dict[str, Any]) -> dict[str, Any]:
    clean: dict[str, Any] = {}
    if "previewQuality" in patch and patch["previewQuality"] in ALLOWED_PREVIEW_QUALITIES:
        clean["previewQuality"] = patch["previewQuality"]
    if "autoPreviewOnHover" in patch and isinstance(patch["autoPreviewOnHover"], bool):
        clean["autoPreviewOnHover"] = patch["autoPreviewOnHover"]
    if "thumbnailMode" in patch and patch["thumbnailMode"] in ALLOWED_THUMBNAIL_MODES:
        clean["thumbnailMode"] = patch["thumbnailMode"]
    if "searchPageSize" in patch:
        try:
            clean["searchPageSize"] = max(4, min(24, int(patch["searchPageSize"])))
        except (TypeError, ValueError):
            pass
    if "defaultPresetId" in patch and isinstance(patch["defaultPresetId"], str) and len(patch["defaultPresetId"]) <= 32:
        clean["defaultPresetId"] = patch["defaultPresetId"]
    if "maxConcurrent" in patch:
        try:
            clean["maxConcurrent"] = max(1, min(4, int(patch["maxConcurrent"])))
        except (TypeError, ValueError):
            pass
    if "theme" in patch and patch["theme"] in {"dark", "light"}:
        clean["theme"] = patch["theme"]

    with _DB_LOCK:
        conn = _get_conn()
        for k, v in clean.items():
            conn.execute(
                """
                INSERT INTO settings (key, value) VALUES (?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value
                """,
                (k, json.dumps(v)),
            )
        conn.commit()
    return get_settings()


def add_library_item(item: dict[str, Any]) -> None:
    with _DB_LOCK:
        conn = _get_conn()
        conn.execute(
            """
            INSERT INTO library_items (
                id, source, video_id, url, title, channel, thumbnail,
                duration, format, quality, file_name, file_path, file_size_bytes, downloaded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                file_name = excluded.file_name,
                file_path = excluded.file_path,
                file_size_bytes = excluded.file_size_bytes,
                downloaded_at = excluded.downloaded_at
            """,
            (
                item["id"],
                item.get("source", "youtube"),
                item["videoId"],
                item["url"],
                item["title"],
                item.get("channel", "YouTube"),
                item.get("thumbnail", ""),
                int(item.get("duration") or 0),
                item["format"],
                item["quality"],
                item["fileName"],
                item["filePath"],
                int(item.get("fileSizeBytes") or 0),
                item["downloadedAt"],
            ),
        )
        conn.commit()


def _row_to_library_dict(row: sqlite3.Row) -> dict[str, Any]:
    file_path = Path(row["file_path"])
    available = file_path.is_file()
    return {
        "id": row["id"],
        "source": row["source"],
        "videoId": row["video_id"],
        "url": row["url"],
        "title": row["title"],
        "channel": row["channel"],
        "thumbnail": row["thumbnail"],
        "duration": row["duration"],
        "format": row["format"],
        "quality": row["quality"],
        "fileName": row["file_name"],
        "fileSizeBytes": row["file_size_bytes"],
        "downloadedAt": row["downloaded_at"],
        "offlineReady": available,
    }


def list_library_items(limit: int = 200) -> list[dict[str, Any]]:
    with _DB_LOCK:
        conn = _get_conn()
        rows = conn.execute(
            "SELECT * FROM library_items ORDER BY downloaded_at DESC LIMIT ?",
            (max(1, min(500, limit)),),
        ).fetchall()
    return [_row_to_library_dict(r) for r in rows]


def get_library_file_info(item_id: str) -> dict[str, Any] | None:
    with _DB_LOCK:
        conn = _get_conn()
        row = conn.execute("SELECT * FROM library_items WHERE id = ?", (item_id,)).fetchone()
    if not row:
        return None
    p = Path(row["file_path"]).resolve()
    lib_resolved = LIBRARY_DIR.resolve()
    if p != lib_resolved and lib_resolved not in p.parents:
        return None
    if not p.is_file():
        return None
    return {
        "id": row["id"],
        "format": row["format"],
        "fileName": row["file_name"],
        "path": p,
        "size": p.stat().st_size,
    }


def delete_library_item(item_id: str) -> bool:
    with _DB_LOCK:
        conn = _get_conn()
        row = conn.execute("SELECT file_path FROM library_items WHERE id = ?", (item_id,)).fetchone()
        conn.execute("DELETE FROM library_items WHERE id = ?", (item_id,))
        conn.commit()
    if row:
        try:
            p = Path(row["file_path"]).resolve()
            lib_resolved = LIBRARY_DIR.resolve()
            if lib_resolved in p.parents and p.is_file():
                p.unlink()
        except Exception:
            pass
        return True
    return False


def clear_library() -> None:
    with _DB_LOCK:
        conn = _get_conn()
        rows = conn.execute("SELECT file_path FROM library_items").fetchall()
        conn.execute("DELETE FROM library_items")
        conn.commit()
    lib_resolved = LIBRARY_DIR.resolve()
    for row in rows:
        try:
            p = Path(row["file_path"]).resolve()
            if lib_resolved in p.parents and p.is_file():
                p.unlink()
        except Exception:
            pass
