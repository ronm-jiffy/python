"""Stremio Cloud Library & Watch History Importer.

Connects to Stremio's official cloud sync API (`https://api.strem.io/api/`) using
either a one-time email/password login (password is NEVER stored) or an existing
Stremio `authKey`, imports all watched movies/series and exact playback timestamps
(`timeOffset`, `duration`, season/episode) into local `HistoryStore`.
"""

from __future__ import annotations

import json
import re
import urllib.request
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from history_store import HistoryStore


STREMIO_API_BASE = "https://api.strem.io/api"
STREMIO_LINK_BASE = "https://link.stremio.com/api/v2"
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) smart-media/1.0"

_RE_IMDB = re.compile(r"^(tt\d{5,10})$")
_RE_SERIES_VID = re.compile(r"^(tt\d{5,10}):(\d+):(\d+)$")


def _stremio_post(endpoint: str, payload: dict, timeout: float = 15.0) -> dict:
    url = f"{STREMIO_API_BASE}/{endpoint.lstrip('/')}"
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=body,
        headers={
            "Content-Type": "application/json",
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="replace"))
    if isinstance(data, dict) and data.get("error"):
        err = data["error"]
        msg = err.get("message") if isinstance(err, dict) else str(err)
        raise RuntimeError(f"Stremio API error: {msg}")
    return data


def create_stremio_link(timeout: float = 10.0) -> Dict[str, Any]:
    """Create a one-time Stremio Browser/Device Link code & URL (supports Google/Facebook login)."""
    url = f"{STREMIO_LINK_BASE}/create?type=Create"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="replace"))
    result = data.get("result") or {}
    code = str(result.get("code") or "").strip()
    link = str(result.get("link") or "").strip()
    qrcode = str(result.get("qrcode") or "").strip()
    if not code or not link:
        raise RuntimeError(f"Failed to create Stremio browser link: {data}")
    return {"code": code, "link": link, "qrcode": qrcode}


def read_stremio_link(code: str, timeout: float = 10.0) -> Optional[str]:
    """Poll Stremio link code; returns authKey once user approves in browser, else None."""
    clean_code = code.strip()
    if not clean_code:
        return None
    url = f"{STREMIO_LINK_BASE}/read?type=Read&code={clean_code}"
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="replace"))
    result = data.get("result") or {}
    auth_key = str(result.get("authKey") or "").strip()
    return auth_key or None


def stremio_login(email: str, password: str, timeout: float = 15.0) -> str:
    """Authenticate with Stremio API and return a transient authKey (does not persist password)."""
    data = _stremio_post(
        "login",
        {
            "type": "Login",
            "email": email.strip(),
            "password": password,
            "facebook": False,
        },
        timeout=timeout,
    )
    result = data.get("result") or {}
    auth_key = str(result.get("authKey") or "").strip()
    if not auth_key:
        raise RuntimeError("Stremio login succeeded but returned no authKey.")
    return auth_key


def fetch_stremio_library(auth_key: str, timeout: float = 20.0) -> List[Dict[str, Any]]:
    """Fetch all `libraryItem` entries from the user's Stremio cloud datastore."""
    data = _stremio_post(
        "datastoreGet",
        {
            "authKey": auth_key.strip(),
            "collection": "libraryItem",
            "ids": [],
            "all": True,
        },
        timeout=timeout,
    )
    result = data.get("result")
    return result if isinstance(result, list) else []


def _parse_iso_timestamp(ts_str: str) -> float:
    if not ts_str:
        return 0.0
    try:
        cleaned = ts_str.strip().replace("Z", "+00:00")
        return datetime.fromisoformat(cleaned).timestamp()
    except Exception:
        return 0.0


def parse_stremio_library_item(item: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    """Convert a single Stremio libraryItem dict into normalized HistoryStore fields."""
    if not isinstance(item, dict):
        return None
    if item.get("removed"):
        return None

    raw_id = str(item.get("_id") or "").strip()
    if not _RE_IMDB.match(raw_id):
        return None

    media_type = str(item.get("type") or "movie").lower()
    if media_type not in ("movie", "series"):
        return None

    state = item.get("state") or {}
    time_offset_ms = float(state.get("timeOffset") or 0.0)
    duration_ms = float(state.get("duration") or 0.0)
    times_watched = int(state.get("timesWatched") or 0)
    flagged_watched = int(state.get("flaggedWatched") or 0)
    video_id = str(state.get("video_id") or "").strip()

    pos_sec = max(0.0, time_offset_ms / 1000.0)
    dur_sec = max(0.0, duration_ms / 1000.0)

    # Ignore items merely saved to library that have never been played
    if pos_sec < 30.0 and times_watched <= 0 and flagged_watched <= 0:
        return None

    season: Optional[int] = None
    episode: Optional[int] = None
    if media_type == "series":
        m = _RE_SERIES_VID.match(video_id)
        if m:
            season = int(m.group(2))
            episode = int(m.group(3))

    last_watched = _parse_iso_timestamp(str(state.get("lastWatched") or item.get("_mtime") or ""))
    progress = (pos_sec / dur_sec) if dur_sec > 0 else 0.0
    completed = bool(flagged_watched > 0 or (dur_sec > 0 and progress >= 0.90) or (times_watched > 0 and pos_sec < 60.0))

    return {
        "imdb_id": raw_id,
        "media_type": media_type,
        "season": season,
        "episode": episode,
        "title": str(item.get("name") or raw_id),
        "year": str(item.get("year") or ""),
        "poster": str(item.get("poster") or ""),
        "position_sec": pos_sec,
        "duration_sec": dur_sec,
        "completed": completed,
        "times_watched": max(times_watched, 1 if completed else 0),
        "updated_at": last_watched,
    }


def import_stremio_items_to_store(
    store: HistoryStore,
    raw_items: List[Dict[str, Any]],
) -> Dict[str, Any]:
    """Import a list of Stremio libraryItem dicts into HistoryStore."""
    imported_in_progress = 0
    imported_completed = 0
    skipped = 0

    for raw in raw_items:
        parsed = parse_stremio_library_item(raw)
        if not parsed:
            skipped += 1
            continue

        store.upsert_progress(
            imdb_id=parsed["imdb_id"],
            title=parsed["title"],
            media_type=parsed["media_type"],
            season=parsed["season"],
            episode=parsed["episode"],
            year=parsed["year"],
            poster=parsed["poster"],
            position_sec=parsed["position_sec"],
            duration_sec=parsed["duration_sec"],
            completed=parsed["completed"],
            times_watched=parsed["times_watched"],
            source="stremio",
            updated_at=parsed["updated_at"],
            only_if_newer=True,
        )
        if parsed["completed"]:
            imported_completed += 1
        else:
            imported_in_progress += 1

    return {
        "ok": True,
        "total_library_items": len(raw_items),
        "imported_in_progress": imported_in_progress,
        "imported_completed": imported_completed,
        "skipped": skipped,
    }


def import_stremio_json_to_store(store: HistoryStore, data: Any) -> Dict[str, Any]:
    """Import Stremio exported userData JSON (dict with library/libraryItem or list)."""
    if isinstance(data, list):
        items = data
    elif isinstance(data, dict):
        items = (
            data.get("library")
            or data.get("libraryItem")
            or data.get("result")
            or []
        )
        if isinstance(items, dict):
            items = list(items.values())
    else:
        raise ValueError("Unsupported JSON format: expected a Stremio export object or list.")

    if not isinstance(items, list):
        raise ValueError("Could not find a valid library list in the uploaded Stremio JSON.")

    return import_stremio_items_to_store(store, items)


def sync_stremio_to_store(
    store: HistoryStore,
    auth_key: Optional[str] = None,
    email: Optional[str] = None,
    password: Optional[str] = None,
) -> Dict[str, Any]:
    """Import Stremio watch history & Continue Watching into local HistoryStore."""
    key = (auth_key or "").strip()
    if not key:
        if not email or not password:
            raise ValueError("Provide either Stremio auth_key or email + password.")
        key = stremio_login(email, password)

    raw_items = fetch_stremio_library(key)
    return import_stremio_items_to_store(store, raw_items)
