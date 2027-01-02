"""Local SQLite persistence for watch history, Continue Watching, and app settings.

Stores progress on the NUC (`data/smart_media.db`) without external dependencies:
- Continue Watching (movies & series episodes, plus auto "Next Episode" suggestions)
- Watched history (for recommendation seeding & already-watched filtering)
- App settings (e.g., optional TMDB API key)
"""

from __future__ import annotations

import contextlib
import json
import os
import re
import sqlite3
import threading
import time
from pathlib import Path
from typing import Any, Dict, Iterator, List, Optional, Set


DEFAULT_DB_PATH = Path(__file__).resolve().parent / "data" / "smart_media.db"

_RE_RELEASE_GROUP = re.compile(r"-([A-Za-z0-9]{2,18})(?:\.[A-Za-z0-9]{2,4})?$")


def extract_release_group(title: str) -> str:
    """Extract release group tag (e.g. 'FLUX', 'NTb', 'Vyndros') from a torrent filename."""
    clean = Path(title.strip()).name
    m = _RE_RELEASE_GROUP.search(clean)
    if not m:
        return ""
    grp = m.group(1).strip()
    # Ignore generic codec/resolution suffixes
    if grp.lower() in ("h264", "h265", "x264", "x265", "hevc", "dl", "rip", "ac3", "eac3", "aac", "dts", "ddp", "dd5"):
        return ""
    return grp


class HistoryStore:
    """Thread-safe SQLite store for watch progress and user settings."""

    def __init__(self, db_path: Optional[Path | str] = None) -> None:
        self.db_path = Path(db_path) if db_path else Path(os.getenv("SMART_MEDIA_DB_PATH", str(DEFAULT_DB_PATH)))
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._init_schema()

    @contextlib.contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS watch_history (
                    imdb_id TEXT NOT NULL,
                    media_type TEXT NOT NULL DEFAULT 'movie',
                    season INTEGER NOT NULL DEFAULT 0,
                    episode INTEGER NOT NULL DEFAULT 0,
                    title TEXT NOT NULL DEFAULT '',
                    year TEXT NOT NULL DEFAULT '',
                    poster TEXT NOT NULL DEFAULT '',
                    genres TEXT NOT NULL DEFAULT '[]',
                    position_sec REAL NOT NULL DEFAULT 0.0,
                    duration_sec REAL NOT NULL DEFAULT 0.0,
                    completed INTEGER NOT NULL DEFAULT 0,
                    times_watched INTEGER NOT NULL DEFAULT 0,
                    last_info_hash TEXT NOT NULL DEFAULT '',
                    last_torrent_json TEXT NOT NULL DEFAULT '',
                    source TEXT NOT NULL DEFAULT 'local',
                    dismissed INTEGER NOT NULL DEFAULT 0,
                    updated_at REAL NOT NULL DEFAULT 0.0,
                    PRIMARY KEY (imdb_id, media_type, season, episode)
                );

                CREATE INDEX IF NOT EXISTS idx_watch_updated
                    ON watch_history (updated_at DESC);

                CREATE TABLE IF NOT EXISTS app_settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS torrent_health (
                    info_hash TEXT PRIMARY KEY,
                    fail_fast_count INTEGER NOT NULL DEFAULT 0,
                    crash_count INTEGER NOT NULL DEFAULT 0,
                    success_count INTEGER NOT NULL DEFAULT 0,
                    last_reason TEXT NOT NULL DEFAULT '',
                    updated_at REAL NOT NULL DEFAULT 0.0
                );
                """
            )
            # Safe schema migration for existing SQLite databases
            cols = {str(r["name"]) for r in conn.execute("PRAGMA table_info(watch_history)").fetchall()}
            if "last_torrent_json" not in cols:
                conn.execute("ALTER TABLE watch_history ADD COLUMN last_torrent_json TEXT NOT NULL DEFAULT ''")

    def get_setting(self, key: str, default: str = "") -> str:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT value FROM app_settings WHERE key = ?", (key,)).fetchone()
            return str(row["value"]) if row else default

    def set_setting(self, key: str, value: str) -> None:
        with self._lock, self._connect() as conn:
            if value == "":
                conn.execute("DELETE FROM app_settings WHERE key = ?", (key,))
            else:
                conn.execute(
                    "INSERT INTO app_settings (key, value) VALUES (?, ?) "
                    "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    (key, value),
                )

    def upsert_progress(
        self,
        imdb_id: str,
        title: str = "",
        media_type: str = "movie",
        season: Optional[int] = None,
        episode: Optional[int] = None,
        year: str = "",
        poster: str = "",
        genres: Optional[List[str]] = None,
        position_sec: float = 0.0,
        duration_sec: float = 0.0,
        completed: Optional[bool] = None,
        times_watched: int = 0,
        last_info_hash: str = "",
        last_torrent: Optional[Dict[str, Any]] = None,
        source: str = "local",
        updated_at: Optional[float] = None,
        only_if_newer: bool = False,
        preserve_further_progress: bool = False,
    ) -> None:
        """Insert or update watch progress for a movie or series episode (supports rewatch & torrent cache)."""
        imdb_clean = imdb_id.strip()
        if not imdb_clean:
            return

        s_num = int(season or 0) if media_type == "series" else 0
        e_num = int(episode or 0) if media_type == "series" else 0
        pos = max(0.0, float(position_sec or 0.0))
        dur = max(0.0, float(duration_sec or 0.0))
        ts = float(updated_at if updated_at is not None else time.time())

        # Determine completion automatically if not explicitly provided.
        # For local playback, actively watching (<90%) ALWAYS marks in-progress (even on rewatch!).
        progress = (pos / dur) if dur > 0 else 0.0
        if completed is None:
            if source == "local":
                is_done = 1 if (dur > 0 and progress >= 0.90) else 0
            else:
                is_done = 1 if (progress >= 0.90 or (times_watched > 0 and pos < 60.0)) else 0
        else:
            is_done = 1 if completed else 0

        eff_watched = max(int(times_watched or 0), 1 if is_done else 0)
        genres_json = json.dumps(genres or [], ensure_ascii=False)
        torrent_json = ""
        if isinstance(last_torrent, dict) and last_torrent.get("info_hash"):
            t_copy = dict(last_torrent)
            if not t_copy.get("release_group") and t_copy.get("title"):
                t_copy["release_group"] = extract_release_group(str(t_copy["title"]))
            torrent_json = json.dumps(t_copy, ensure_ascii=False)

        with self._lock, self._connect() as conn:
            # If user starts watching/rewatching locally, un-dismiss any prior dismissed rows of this title
            if source == "local":
                conn.execute(
                    "UPDATE watch_history SET dismissed = 0 WHERE imdb_id=? AND media_type=?",
                    (imdb_clean, media_type),
                )

            existing = conn.execute(
                "SELECT * FROM watch_history WHERE imdb_id=? AND media_type=? AND season=? AND episode=?",
                (imdb_clean, media_type, s_num, e_num),
            ).fetchone()

            if existing:
                if only_if_newer and float(existing["updated_at"]) >= ts:
                    # Still enrich missing metadata (poster/genres/title) without clobbering newer position
                    new_title = existing["title"] or title
                    new_poster = existing["poster"] or poster
                    new_year = existing["year"] or year
                    new_genres = existing["genres"] if existing["genres"] != "[]" else genres_json
                    conn.execute(
                        "UPDATE watch_history SET title=?, year=?, poster=?, genres=? "
                        "WHERE imdb_id=? AND media_type=? AND season=? AND episode=?",
                        (new_title, new_year, new_poster, new_genres, imdb_clean, media_type, s_num, e_num),
                    )
                    return

                new_title = title or existing["title"]
                new_year = year or existing["year"]
                new_poster = poster or existing["poster"]
                new_genres = genres_json if genres else existing["genres"]
                new_hash = last_info_hash or existing["last_info_hash"]
                new_torrent_json = torrent_json or existing["last_torrent_json"]
                prev_times = int(existing["times_watched"])
                # Preserve prior completion count on rewatch; bump if finishing a rewatch
                if source == "local" and is_done == 1 and int(existing["completed"]) == 0 and prev_times >= 1:
                    new_times = prev_times + 1
                else:
                    new_times = max(prev_times, eff_watched)
                new_dur = dur if dur > 0 else float(existing["duration_sec"])
                dismissed = 0 if source == "local" else int(existing["dismissed"])
                existing_pos = float(existing["position_sec"] or 0.0)
                existing_completed = int(existing["completed"] or 0)
                eff_pos = pos
                if preserve_further_progress and existing_completed == 0 and existing_pos > pos and is_done == 0:
                    eff_pos = existing_pos

                conn.execute(
                    """
                    UPDATE watch_history
                    SET title=?, year=?, poster=?, genres=?, position_sec=?, duration_sec=?,
                        completed=?, times_watched=?, last_info_hash=?, last_torrent_json=?,
                        source=?, dismissed=?, updated_at=?
                    WHERE imdb_id=? AND media_type=? AND season=? AND episode=?
                    """,
                    (
                        new_title, new_year, new_poster, new_genres, eff_pos, new_dur,
                        is_done, new_times, new_hash, new_torrent_json, source, dismissed, ts,
                        imdb_clean, media_type, s_num, e_num,
                    ),
                )
            else:
                conn.execute(
                    """
                    INSERT INTO watch_history (
                        imdb_id, media_type, season, episode, title, year, poster, genres,
                        position_sec, duration_sec, completed, times_watched, last_info_hash,
                        last_torrent_json, source, dismissed, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
                    """,
                    (
                        imdb_clean, media_type, s_num, e_num, title or imdb_clean, year, poster,
                        genres_json, pos, dur, is_done, eff_watched, last_info_hash,
                        torrent_json, source, ts,
                    ),
                )

    def _row_to_dict(self, row: sqlite3.Row) -> Dict[str, Any]:
        pos = float(row["position_sec"] or 0.0)
        dur = float(row["duration_sec"] or 0.0)
        pct = min(100.0, (pos / dur) * 100.0) if dur > 0 else 0.0
        try:
            genres = json.loads(row["genres"] or "[]")
        except Exception:
            genres = []
        last_torrent: Optional[Dict[str, Any]] = None
        raw_tj = row["last_torrent_json"] if "last_torrent_json" in row.keys() else ""
        if raw_tj:
            try:
                parsed_t = json.loads(raw_tj)
                if isinstance(parsed_t, dict):
                    last_torrent = parsed_t
            except Exception:
                pass
        completed_flag = bool(row["completed"])
        times_watched = int(row["times_watched"])
        return {
            "imdb_id": row["imdb_id"],
            "media_type": row["media_type"],
            "season": int(row["season"]) if row["media_type"] == "series" and int(row["season"]) > 0 else None,
            "episode": int(row["episode"]) if row["media_type"] == "series" and int(row["episode"]) > 0 else None,
            "title": row["title"],
            "year": row["year"],
            "poster": row["poster"],
            "genres": genres,
            "position_sec": round(pos, 1),
            "duration_sec": round(dur, 1),
            "progress_pct": round(pct, 1),
            "completed": completed_flag,
            "times_watched": times_watched,
            "is_rewatch": bool(times_watched >= 1 and not completed_flag),
            "last_info_hash": row["last_info_hash"],
            "last_torrent": last_torrent,
            "source": row["source"],
            "updated_at": float(row["updated_at"]),
            "is_next_episode": False,
        }

    def get_preferred_torrent(
        self,
        imdb_id: str,
        media_type: str = "movie",
        season: Optional[int] = None,
        episode: Optional[int] = None,
    ) -> Optional[Dict[str, Any]]:
        """Return saved working torrent info for this exact title/episode or series release-group continuity."""
        imdb_clean = imdb_id.strip()
        if not imdb_clean:
            return None
        s_num = int(season or 0) if media_type == "series" else 0
        e_num = int(episode or 0) if media_type == "series" else 0

        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT last_info_hash, last_torrent_json FROM watch_history "
                "WHERE imdb_id=? AND media_type=? AND season=? AND episode=?",
                (imdb_clean, media_type, s_num, e_num),
            ).fetchone()
            if row and (row["last_info_hash"] or row["last_torrent_json"]):
                t_obj = None
                if row["last_torrent_json"]:
                    try:
                        t_obj = json.loads(row["last_torrent_json"])
                    except Exception:
                        t_obj = None
                ih = str((t_obj or {}).get("info_hash") or row["last_info_hash"] or "").lower()
                if ih:
                    rg = str((t_obj or {}).get("release_group") or extract_release_group(str((t_obj or {}).get("title") or "")))
                    return {"exact": True, "info_hash": ih, "torrent": t_obj, "release_group": rg}

            if media_type == "series":
                srow = conn.execute(
                    "SELECT last_info_hash, last_torrent_json FROM watch_history "
                    "WHERE imdb_id=? AND media_type='series' AND (last_torrent_json != '' OR last_info_hash != '') "
                    "ORDER BY updated_at DESC LIMIT 1",
                    (imdb_clean,),
                ).fetchone()
                if srow:
                    t_obj = None
                    if srow["last_torrent_json"]:
                        try:
                            t_obj = json.loads(srow["last_torrent_json"])
                        except Exception:
                            t_obj = None
                    ih = str((t_obj or {}).get("info_hash") or srow["last_info_hash"] or "").lower()
                    rg = str((t_obj or {}).get("release_group") or extract_release_group(str((t_obj or {}).get("title") or "")))
                    if rg or ih:
                        return {"exact": False, "info_hash": ih, "torrent": t_obj, "release_group": rg}
        return None

    def get_item_progress(
        self,
        imdb_id: str,
        media_type: str = "movie",
        season: Optional[int] = None,
        episode: Optional[int] = None,
    ) -> Optional[Dict[str, Any]]:
        s_num = int(season or 0) if media_type == "series" else 0
        e_num = int(episode or 0) if media_type == "series" else 0
        with self._lock, self._connect() as conn:
            row = conn.execute(
                "SELECT * FROM watch_history WHERE imdb_id=? AND media_type=? AND season=? AND episode=?",
                (imdb_id.strip(), media_type, s_num, e_num),
            ).fetchone()
            return self._row_to_dict(row) if row else None

    def get_continue_watching(self, limit: int = 12) -> List[Dict[str, Any]]:
        """Return in-progress movies/episodes plus automatic 'Next Episode' cards for series."""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT * FROM watch_history
                WHERE dismissed = 0
                ORDER BY updated_at DESC
                LIMIT 100
                """
            ).fetchall()

        # Track which series already had higher/later episodes completed (indicates Rewatch!)
        max_completed_se: Dict[str, tuple[int, int]] = {}
        for row in rows:
            if row["media_type"] == "series" and int(row["completed"]):
                iid = str(row["imdb_id"])
                se = (int(row["season"] or 0), int(row["episode"] or 0))
                if se > max_completed_se.get(iid, (0, 0)):
                    max_completed_se[iid] = se

        results: List[Dict[str, Any]] = []
        seen_titles: Set[str] = set()

        for row in rows:
            item = self._row_to_dict(row)
            key = f"{item['media_type']}:{item['imdb_id']}"
            if key in seen_titles:
                continue

            pos = item["position_sec"]
            dur = item["duration_sec"]
            pct = item["progress_pct"]

            # Active in-progress movie or episode (including rewatches!)
            if not item["completed"] and pos >= 15.0 and (dur == 0 or pct < 92.0):
                seen_titles.add(key)
                if (
                    item["media_type"] == "series"
                    and item["season"]
                    and item["episode"]
                    and max_completed_se.get(item["imdb_id"], (0, 0)) >= (int(item["season"]), int(item["episode"]))
                ):
                    item["is_rewatch"] = True
                results.append(item)
            # Completed series episode -> candidate for Next Episode or "Caught Up"
            elif (
                item["media_type"] == "series"
                and item["completed"]
                and item["season"]
                and item["episode"]
            ):
                seen_titles.add(key)
                next_ep = dict(item)
                w_s = int(item["season"])
                w_e = int(item["episode"])
                next_ep["watched_season"] = w_s
                next_ep["watched_episode"] = w_e
                next_ep["episode"] = w_e + 1
                next_ep["position_sec"] = 0.0
                next_ep["duration_sec"] = 0.0
                next_ep["progress_pct"] = 0.0
                next_ep["completed"] = False
                next_ep["is_next_episode"] = True
                # If a later episode was already completed previously, this is a rewatch!
                next_ep["is_rewatch"] = bool(
                    item["times_watched"] >= 2 or max_completed_se.get(item["imdb_id"], (0, 0)) > (w_s, w_e)
                )
                results.append(next_ep)

            if len(results) >= limit:
                break

        return results

    def get_watched_titles(self, limit: int = 30) -> List[Dict[str, Any]]:
        """Return unique recently watched titles (movies & series) for recommendation seeding."""
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                """
                SELECT * FROM watch_history
                WHERE media_type IN ('movie', 'series')
                  AND (completed = 1 OR times_watched > 0 OR position_sec >= 300)
                ORDER BY updated_at DESC
                LIMIT 200
                """
            ).fetchall()

        unique: List[Dict[str, Any]] = []
        seen: Set[str] = set()
        for row in rows:
            imdb_id = str(row["imdb_id"])
            if imdb_id in seen:
                continue
            seen.add(imdb_id)
            unique.append(self._row_to_dict(row))
            if len(unique) >= limit:
                break
        return unique

    def get_all_seen_imdb_ids(self) -> Set[str]:
        with self._lock, self._connect() as conn:
            rows = conn.execute("SELECT DISTINCT imdb_id FROM watch_history").fetchall()
            return {str(r["imdb_id"]) for r in rows}

    def dismiss_item(
        self,
        imdb_id: str,
        media_type: str = "movie",
        season: Optional[int] = None,
        episode: Optional[int] = None,
    ) -> None:
        """Hide an item from Continue Watching (marks dismissed=1 across matching series/movie)."""
        with self._lock, self._connect() as conn:
            if media_type == "series" and season is None and episode is None:
                conn.execute(
                    "UPDATE watch_history SET dismissed = 1 WHERE imdb_id=? AND media_type='series'",
                    (imdb_id.strip(),),
                )
            else:
                s_num = int(season or 0) if media_type == "series" else 0
                e_num = int(episode or 0) if media_type == "series" else 0
                conn.execute(
                    "UPDATE watch_history SET dismissed = 1 WHERE imdb_id=? AND media_type=? AND season=? AND episode=?",
                    (imdb_id.strip(), media_type, s_num, e_num),
                )

    def stats(self) -> Dict[str, int]:
        with self._lock, self._connect() as conn:
            total = conn.execute("SELECT COUNT(DISTINCT imdb_id) FROM watch_history").fetchone()[0]
            completed = conn.execute(
                "SELECT COUNT(DISTINCT imdb_id) FROM watch_history WHERE completed = 1 OR times_watched > 0"
            ).fetchone()[0]
            return {"total_titles": int(total), "completed_titles": int(completed)}

    # --- Torrent Reliability / Health Memory ---

    def record_torrent_outcome(
        self,
        info_hash: str,
        outcome: str,  # "fail_fast" | "crash" | "success"
        reason: str = "",
        updated_at: Optional[float] = None,
    ) -> None:
        """Record real-world torrent playback outcome to adjust future rankings."""
        ih = info_hash.strip().lower()
        if not ih:
            return
        ts = float(updated_at if updated_at is not None else time.time())
        ff_inc = 1 if outcome == "fail_fast" else 0
        cr_inc = 1 if outcome == "crash" else 0
        ok_inc = 1 if outcome == "success" else 0

        with self._lock, self._connect() as conn:
            existing = conn.execute(
                "SELECT * FROM torrent_health WHERE info_hash = ?", (ih,)
            ).fetchone()
            if existing:
                if outcome == "success":
                    # A clean playback clears stale fail_fast penalties
                    new_ff = 0
                    new_cr = max(0, int(existing["crash_count"]) - 1)
                else:
                    new_ff = int(existing["fail_fast_count"]) + ff_inc
                    new_cr = int(existing["crash_count"]) + cr_inc
                new_ok = int(existing["success_count"]) + ok_inc
                conn.execute(
                    """
                    UPDATE torrent_health
                    SET fail_fast_count=?, crash_count=?, success_count=?, last_reason=?, updated_at=?
                    WHERE info_hash=?
                    """,
                    (new_ff, new_cr, new_ok, reason[:240], ts, ih),
                )
            else:
                conn.execute(
                    """
                    INSERT INTO torrent_health (
                        info_hash, fail_fast_count, crash_count, success_count, last_reason, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?)
                    """,
                    (ih, ff_inc, cr_inc, ok_inc, reason[:240], ts),
                )

    def get_torrent_health_map(self, info_hashes: List[str], now: Optional[float] = None) -> Dict[str, Dict[str, Any]]:
        """Return health adjustments & UI badges for a batch of info_hashes."""
        cleaned = [h.strip().lower() for h in info_hashes if h]
        if not cleaned:
            return {}
        now_ts = float(now if now is not None else time.time())
        placeholders = ",".join("?" for _ in cleaned)
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                f"SELECT * FROM torrent_health WHERE info_hash IN ({placeholders})",
                cleaned,
            ).fetchall()

        result: Dict[str, Dict[str, Any]] = {}
        for row in rows:
            age_days = max(0.0, (now_ts - float(row["updated_at"])) / 86400.0)
            ff = int(row["fail_fast_count"]) if age_days <= 7.0 else 0
            cr = int(row["crash_count"]) if age_days <= 30.0 else 0
            ok = int(row["success_count"])

            delta = 0.0
            badge = ""
            kind = "neutral"
            if cr > 0:
                delta -= min(cr * 40.0, 80.0)
                badge = f"קרס בעבר ({cr}x)"
                kind = "bad"
            if ff > 0:
                delta -= min(ff * 15.0, 45.0)
                if not badge:
                    badge = f"איטי בעבר ({ff}x)"
                    kind = "warn"
            if ok > 0 and cr == 0 and ff == 0:
                delta += min(ok * 15.0, 25.0)
                badge = "עבד חלק בעבר"
                kind = "good"

            if delta != 0.0 or badge:
                result[str(row["info_hash"])] = {
                    "score_delta": round(delta, 1),
                    "badge": badge,
                    "kind": kind,
                    "fail_fast_count": ff,
                    "crash_count": cr,
                    "success_count": ok,
                    "last_reason": str(row["last_reason"] or ""),
                }
        return result
