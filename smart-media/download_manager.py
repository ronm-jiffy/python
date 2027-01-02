"""Pre-Download to Server Manager with Resumable `.part` Downloads & Completion Notifications.

Implements Section 7 & Section 2c of gaps-report:
- Checks `LocalMediaIndex` FIRST before starting any P2P work (cancels download if valid local file exists).
- Enforces disk-space reserve & mounted external HDD checks strictly inside mapped folders.
- Uses redesigned `race_candidates_for_download` (sustained downloadability over instant live bitrate).
- Streams winning file from TorrServer HTTP to `<target>.part` with HTTP `Range` resume on drops.
- Atomically renames `.part` -> final file, validates via `ffprobe` + Q80T check, registers in
  `local_media_index`, cleans TorrServer RAM, and kicks off lean local-only seek thumbnail generation.
- Broadcasts live progress over SSE and triggers optional webhook notification upon completion.
"""

from __future__ import annotations

import contextlib
import json
import os
import queue
import sqlite3
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional

from app_logger import get_logger
from config import Config
from history_store import HistoryStore
from local_media import LocalMediaIndex
from p2p_engine import (
    FailFastError,
    PreparedStream,
    TorrServerClient,
    race_candidates_for_download,
)
from quality_scorer import ScoredCandidate, TorrentCandidate, score_candidate

dl_logger = get_logger("downloads")


class DownloadManager:
    """Thread-safe background pre-download manager with SQLite persistence and SSE notifications."""

    def __init__(
        self,
        config: Optional[Config] = None,
        history_store: Optional[HistoryStore] = None,
        local_media: Optional[LocalMediaIndex] = None,
        ts_client: Optional[TorrServerClient] = None,
        race_fn: Optional[Callable[..., PreparedStream]] = None,
        generate_thumbs_on_complete: bool = True,
    ) -> None:
        self.config = config or Config()
        self.store = history_store or HistoryStore()
        self.local_media = local_media or LocalMediaIndex(history_store=self.store)
        self.ts_client = ts_client or TorrServerClient(base_url=self.config.torrserver_url)
        self.race_fn = race_fn or race_candidates_for_download
        self.generate_thumbs_on_complete = generate_thumbs_on_complete

        self.db_path = self.store.db_path
        self._lock = threading.RLock()
        self._cancel_events: Dict[str, threading.Event] = {}
        self._active_hashes: Dict[str, str] = {}
        self._subscribers: List[queue.Queue] = []

        self._init_schema()
        self._recover_interrupted_jobs()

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
                CREATE TABLE IF NOT EXISTS download_jobs (
                    job_id TEXT PRIMARY KEY,
                    imdb_id TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL,
                    media_type TEXT NOT NULL DEFAULT 'movie',
                    year TEXT NOT NULL DEFAULT '',
                    poster TEXT NOT NULL DEFAULT '',
                    season INTEGER NOT NULL DEFAULT 0,
                    episode INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL DEFAULT 'queued',
                    message TEXT NOT NULL DEFAULT '',
                    error TEXT NOT NULL DEFAULT '',
                    info_hash TEXT NOT NULL DEFAULT '',
                    source_title TEXT NOT NULL DEFAULT '',
                    target_path TEXT NOT NULL DEFAULT '',
                    part_path TEXT NOT NULL DEFAULT '',
                    total_bytes INTEGER NOT NULL DEFAULT 0,
                    downloaded_bytes INTEGER NOT NULL DEFAULT 0,
                    speed_bps REAL NOT NULL DEFAULT 0.0,
                    eta_sec REAL NOT NULL DEFAULT 0.0,
                    local_media_id INTEGER NOT NULL DEFAULT 0,
                    created_at REAL NOT NULL DEFAULT 0.0,
                    updated_at REAL NOT NULL DEFAULT 0.0,
                    completed_at REAL NOT NULL DEFAULT 0.0
                );
                """
            )

    def _recover_interrupted_jobs(self) -> None:
        """Mark any leftover in-flight jobs from a previous server crash/restart as interrupted."""
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                UPDATE download_jobs
                SET status = 'error',
                    error = 'השרת אותחל באמצע ההורדה — ניתן להפעיל מחדש (המשך מנקודת העצירה)',
                    speed_bps = 0.0,
                    updated_at = ?
                WHERE status IN ('queued', 'racing', 'downloading', 'validating')
                """,
                (time.time(),),
            )

    # --- SSE Pub/Sub ---

    def subscribe(self) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=64)
        with self._lock:
            self._subscribers.append(q)
            snapshot = {"type": "snapshot", "jobs": self.list_jobs()}
        q.put_nowait(snapshot)
        return q

    def unsubscribe(self, q: queue.Queue) -> None:
        with self._lock:
            if q in self._subscribers:
                self._subscribers.remove(q)

    def _broadcast(self, event_type: str = "update", job: Optional[Dict[str, Any]] = None) -> None:
        payload: Dict[str, Any] = {
            "type": event_type,
            "jobs": self.list_jobs(),
        }
        if job is not None:
            payload["job"] = job
        with self._lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                q.put_nowait(payload)
            except queue.Full:
                try:
                    q.get_nowait()
                    q.put_nowait(payload)
                except Exception:
                    pass

    # --- Job Serialization & Queries ---

    def _row_to_dict(self, row: sqlite3.Row) -> Dict[str, Any]:
        total = int(row["total_bytes"] or 0)
        done = int(row["downloaded_bytes"] or 0)
        pct = round(min(100.0, (done / total) * 100.0), 1) if total > 0 else (100.0 if row["status"] == "completed" else 0.0)
        speed_bps = float(row["speed_bps"] or 0.0)
        return {
            "job_id": str(row["job_id"]),
            "imdb_id": str(row["imdb_id"]),
            "title": str(row["title"]),
            "media_type": str(row["media_type"]),
            "year": str(row["year"]),
            "poster": str(row["poster"]),
            "season": int(row["season"]) if row["media_type"] == "series" and int(row["season"]) > 0 else None,
            "episode": int(row["episode"]) if row["media_type"] == "series" and int(row["episode"]) > 0 else None,
            "status": str(row["status"]),
            "message": str(row["message"]),
            "error": str(row["error"]),
            "info_hash": str(row["info_hash"]),
            "source_title": str(row["source_title"]),
            "target_path": str(row["target_path"]),
            "total_bytes": total,
            "downloaded_bytes": done,
            "total_gb": round(total / (1024 ** 3), 2),
            "downloaded_gb": round(done / (1024 ** 3), 2),
            "pct": pct,
            "speed_mbs": round(speed_bps / (1024.0 * 1024.0), 2),
            "eta_sec": round(float(row["eta_sec"] or 0.0), 1),
            "local_media_id": int(row["local_media_id"] or 0) or None,
            "created_at": float(row["created_at"] or 0.0),
            "updated_at": float(row["updated_at"] or 0.0),
            "completed_at": float(row["completed_at"] or 0.0),
        }

    def get_job(self, job_id: str) -> Optional[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM download_jobs WHERE job_id = ?", (job_id,)).fetchone()
            return self._row_to_dict(row) if row else None

    def find_active_download(
        self,
        imdb_id: str,
        media_type: str = "movie",
        season: Optional[int] = None,
        episode: Optional[int] = None,
    ) -> Optional[Dict[str, Any]]:
        """Return an in-flight download job for this title/episode, if one is currently running."""
        iid = (imdb_id or "").strip().lower()
        if not iid:
            return None
        s_num = int(season or 0) if media_type == "series" else 0
        e_num = int(episode or 0) if media_type == "series" else 0
        with self._lock, self._connect() as conn:
            row = conn.execute(
                """
                SELECT * FROM download_jobs
                WHERE imdb_id = ? AND media_type = ? AND season = ? AND episode = ?
                  AND status IN ('queued', 'racing', 'downloading', 'validating')
                ORDER BY created_at DESC LIMIT 1
                """,
                (iid, media_type, s_num, e_num),
            ).fetchone()
            return self._row_to_dict(row) if row else None

    def is_hash_active_in_download(self, info_hash: str) -> bool:
        """Return True if any active background download currently uses this TorrServer info_hash."""
        ih = (info_hash or "").strip().lower()
        if not ih:
            return False
        with self._lock:
            return ih in {h.lower() for h in self._active_hashes.values() if h}

    def list_jobs(self, limit: int = 30) -> List[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM download_jobs ORDER BY created_at DESC LIMIT ?",
                (limit,),
            ).fetchall()
            jobs = [self._row_to_dict(r) for r in rows]
        if self.store is not None:
            for j in jobs:
                if j.get("status") == "completed" and j.get("imdb_id"):
                    try:
                        prog = self.store.get_item_progress(
                            imdb_id=j["imdb_id"],
                            media_type=j.get("media_type") or "movie",
                            season=j.get("season"),
                            episode=j.get("episode"),
                        )
                        if (
                            prog
                            and not prog.get("completed")
                            and float(prog.get("position_sec") or 0.0) >= 15.0
                            and (float(prog.get("duration_sec") or 0.0) == 0.0 or float(prog.get("progress_pct") or 0.0) < 92.0)
                        ):
                            j["saved_progress"] = {
                                "position_sec": prog["position_sec"],
                                "duration_sec": prog["duration_sec"],
                                "progress_pct": prog["progress_pct"],
                            }
                    except Exception:
                        pass
        return jobs

    def _update_job(self, job_id: str, event_type: str = "update", **fields: Any) -> Optional[Dict[str, Any]]:
        if not fields:
            return self.get_job(job_id)
        fields["updated_at"] = time.time()
        cols = ", ".join(f"{k} = ?" for k in fields.keys())
        vals = list(fields.values()) + [job_id]
        with self._lock, self._connect() as conn:
            conn.execute(f"UPDATE download_jobs SET {cols} WHERE job_id = ?", vals)
            row = conn.execute("SELECT * FROM download_jobs WHERE job_id = ?", (job_id,)).fetchone()
            job = self._row_to_dict(row) if row else None
        if job:
            self._broadcast(event_type=event_type, job=job)
        return job

    # --- Completion Notifications ---

    def _notify_completion(self, job: Dict[str, Any]) -> None:
        """Send optional webhook notification when a download finishes and is ready for TV playback."""
        url = ""
        if self.store is not None:
            url = self.store.get_setting("notify_webhook_url", "").strip()
        if not url:
            url = (self.config.notify_webhook_url or "").strip()
        if not url:
            return

        ep_tag = (
            f" S{int(job['season']):02d}E{int(job['episode']):02d}"
            if job.get("media_type") == "series" and job.get("season") and job.get("episode")
            else ""
        )
        payload = {
            "event": "download_completed",
            "title": f"{job['title']}{ep_tag}",
            "imdb_id": job.get("imdb_id", ""),
            "media_type": job.get("media_type", "movie"),
            "season": job.get("season"),
            "episode": job.get("episode"),
            "size_gb": job.get("total_gb", 0.0),
            "target_path": job.get("target_path", ""),
            "local_media_id": job.get("local_media_id"),
            "message": f"ההורדה הסתיימה: {job['title']}{ep_tag} ({job.get('total_gb', 0.0)} GB) מוכן לניגון מיידי ב-4K!",
        }
        try:
            req = urllib.request.Request(
                url,
                data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=8.0) as resp:
                resp.read(256)
            dl_logger.info("Sent download completion webhook to %s", url)
        except Exception as exc:
            dl_logger.warning("Download completion webhook failed: %s", exc)

    # --- Public Control API ---

    def start_download(
        self,
        title: str,
        imdb_id: str,
        candidates: List[Dict[str, Any]],
        media_type: str = "movie",
        year: str = "",
        poster: str = "",
        season: Optional[int] = None,
        episode: Optional[int] = None,
        runtime_minutes: float = 120.0,
        max_size_gb: Optional[float] = None,
        fit_free_space: bool = False,
    ) -> Dict[str, Any]:
        """Start a background pre-download to the mapped local storage directory.

        If a valid Q80T-compatible local copy ALREADY exists, cancels P2P immediately
        and returns `already_local=True` along with the local media record.
        Supports `max_size_gb` and `fit_free_space=True` to filter oversized releases.
        """
        # 1. Local Media Check FIRST — never re-download an existing valid file!
        existing_local = self.local_media.find_local_media(
            imdb_id=imdb_id,
            title=title,
            media_type=media_type,
            season=season,
            episode=episode,
            scan_if_missing=True,
        )
        if existing_local is not None:
            dl_logger.info(
                "Skipping download for %s (%s): valid local file already exists at %s",
                title, imdb_id, existing_local["file_path"],
            )
            return {
                "already_local": True,
                "local_media": existing_local,
                "message": "הקובץ כבר קיים ותקין בכונן המקומי — אין צורך בהורדה!",
            }

        if not candidates:
            raise ValueError("נדרש לפחות טורנט אחד תקין לצורך הורדה לשרת.")

        # 2. Pre-flight drive availability & disk space check + optional size filtering
        ok_drive, drive_reason, dest_root = self.local_media.check_space_for_download(media_type, 0)
        if not ok_drive:
            raise ValueError(drive_reason)

        import shutil
        usage = shutil.disk_usage(dest_root)
        reserve_bytes = int(self.local_media.min_free_gb * (1024 ** 3))
        usable_bytes = max(0, usage.free - reserve_bytes)
        usable_gb = usable_bytes / (1024 ** 3)
        free_gb = usage.free / (1024 ** 3)

        filtered_candidates = list(candidates)
        if max_size_gb is not None and max_size_gb > 0:
            limit_bytes = int(float(max_size_gb) * (1024 ** 3))
            filtered_candidates = [
                c for c in filtered_candidates
                if 0 < int(c.get("size_bytes") or 0) <= limit_bytes
            ]
            if not filtered_candidates:
                sizes_gb = sorted(
                    round(int(c.get("size_bytes") or 0) / (1024 ** 3), 2)
                    for c in candidates
                    if int(c.get("size_bytes") or 0) > 0
                )
                min_avail = f" (הגרסה הקטנה ביותר הזמינה היא {sizes_gb[0]} GB)" if sizes_gb else ""
                raise ValueError(f"לא נמצאה גרסה תקינה במשקל של עד {max_size_gb:.1f} GB{min_avail}.")

        if fit_free_space:
            fitting = [
                c for c in filtered_candidates
                if 0 < int(c.get("size_bytes") or 0) <= usable_bytes
            ]
            if not fitting:
                sizes_gb = sorted(
                    round(int(c.get("size_bytes") or 0) / (1024 ** 3), 2)
                    for c in filtered_candidates
                    if int(c.get("size_bytes") or 0) > 0
                )
                min_avail = f" הגרסה הקטנה ביותר הזמינה היא {sizes_gb[0]} GB." if sizes_gb else ""
                raise ValueError(
                    f"אין אף גרסה שנכנסת במקום הפנוי בכונן ({free_gb:.1f} GB פנוי, "
                    f"{usable_gb:.1f} GB זמינים להורדה אחרי רזרבת {self.local_media.min_free_gb:.0f} GB).{min_avail}"
                )
            filtered_candidates = fitting

        est_size = int(filtered_candidates[0].get("size_bytes") or 0)
        ok_space, reason, _dest_root = self.local_media.check_space_for_download(media_type, est_size)
        if not ok_space:
            smaller = sorted(
                (
                    round(int(c.get("size_bytes") or 0) / (1024 ** 3), 2)
                    for c in filtered_candidates
                    if 0 < int(c.get("size_bytes") or 0) <= usable_bytes
                )
            )
            if smaller:
                raise ValueError(
                    f"{reason} (זמין להורדה: {usable_gb:.1f} GB). "
                    f"קיימות {len(smaller)} גרסאות קטנות יותר שכן נכנסות בכונן "
                    f"(מ-{smaller[0]} GB עד {smaller[-1]} GB) — אפשר להוריד אחת מהן עם fit_free_space=true או max_size_gb={usable_gb:.1f}."
                )
            raise ValueError(reason)

        candidates = filtered_candidates

        # Prevent duplicate active job for the same title/episode
        s_num = int(season or 0) if media_type == "series" else 0
        e_num = int(episode or 0) if media_type == "series" else 0
        with self._lock, self._connect() as conn:
            dup = conn.execute(
                """
                SELECT * FROM download_jobs
                WHERE imdb_id = ? AND media_type = ? AND season = ? AND episode = ?
                  AND status IN ('queued', 'racing', 'downloading', 'validating')
                """,
                (imdb_id.lower(), media_type, s_num, e_num),
            ).fetchone()
            if dup:
                return {"already_local": False, "duplicate": True, "job": self._row_to_dict(dup)}

            job_id = uuid.uuid4().hex[:12]
            now = time.time()
            conn.execute(
                """
                INSERT INTO download_jobs (
                    job_id, imdb_id, title, media_type, year, poster, season, episode,
                    status, message, total_bytes, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 'ממתין להתחלת הורדה...', ?, ?, ?)
                """,
                (job_id, imdb_id.lower(), title, media_type, year, poster, s_num, e_num, est_size, now, now),
            )
            cancel_ev = threading.Event()
            self._cancel_events[job_id] = cancel_ev
            job_row = conn.execute("SELECT * FROM download_jobs WHERE job_id = ?", (job_id,)).fetchone()
            job = self._row_to_dict(job_row)

        self._broadcast(event_type="created", job=job)

        worker = threading.Thread(
            target=self._run_download_job,
            kwargs={
                "job_id": job_id,
                "cancel_ev": cancel_ev,
                "title": title,
                "imdb_id": imdb_id,
                "candidates": list(candidates),
                "media_type": media_type,
                "year": year,
                "season": season,
                "episode": episode,
                "runtime_minutes": runtime_minutes,
            },
            daemon=True,
        )
        worker.start()
        return {"already_local": False, "job": job}

    def cancel_download(self, job_id: str, delete_part: bool = True) -> Dict[str, Any]:
        """Cancel an active download job (or delete a finished/errored job entry from the list)."""
        with self._lock:
            ev = self._cancel_events.get(job_id)
            ih = self._active_hashes.pop(job_id, "")
        if ev is not None:
            ev.set()
        if ih:
            try:
                self.ts_client.remove_torrent(ih)
            except Exception:
                pass

        job = self.get_job(job_id)
        if not job:
            return {"ok": False, "error": "Job not found"}

        if job["status"] in ("queued", "racing", "downloading", "validating"):
            if delete_part:
                with self._lock, self._connect() as conn:
                    row = conn.execute("SELECT part_path FROM download_jobs WHERE job_id = ?", (job_id,)).fetchone()
                if row and row["part_path"]:
                    pp = Path(str(row["part_path"]))
                    if pp.is_file() and self.local_media.is_within_mapped_dirs(pp):
                        try:
                            pp.unlink()
                        except OSError:
                            pass
            updated = self._update_job(
                job_id,
                event_type="cancelled",
                status="cancelled",
                message="ההורדה בוטלה על ידי המשתמש",
                speed_bps=0.0,
                eta_sec=0.0,
            )
            return {"ok": True, "job": updated}

        # Remove completed/error/cancelled entry from history list (never touches completed video file!)
        with self._lock, self._connect() as conn:
            conn.execute("DELETE FROM download_jobs WHERE job_id = ?", (job_id,))
        self._broadcast(event_type="removed")
        return {"ok": True, "removed": job_id}

    def cleanup_stale_parts(self, max_age_hours: float = 48.0) -> int:
        """Delete orphaned `.part` files older than max_age_hours strictly inside mapped dirs."""
        removed = 0
        cutoff = time.time() - (max_age_hours * 3600.0)
        for root in (self.local_media.get_movies_dir(), self.local_media.get_series_dir()):
            if not (root.exists() and root.is_dir()):
                continue
            for dirpath, _dirnames, filenames in os.walk(root):
                for fname in filenames:
                    if not fname.endswith(".part"):
                        continue
                    p = Path(dirpath) / fname
                    try:
                        if p.stat().st_mtime < cutoff and self.local_media.is_within_mapped_dirs(p):
                            p.unlink()
                            removed += 1
                    except OSError:
                        continue
        return removed

    # --- Background Worker ---

    def _run_download_job(
        self,
        job_id: str,
        cancel_ev: threading.Event,
        title: str,
        imdb_id: str,
        candidates: List[Dict[str, Any]],
        media_type: str,
        year: str,
        season: Optional[int],
        episode: Optional[int],
        runtime_minutes: float,
    ) -> None:
        active_hash = ""
        try:
            # 1. Build scored queue prioritizing seeders & quality for full-file reliability
            scored_queue: List[ScoredCandidate] = []
            for item in candidates:
                tc = TorrentCandidate(
                    title=str(item.get("title") or ""),
                    info_hash=str(item.get("info_hash") or "").lower(),
                    file_idx=item.get("file_idx"),
                    size_bytes=int(item.get("size_bytes") or 0),
                    seeders=int(item.get("seeders") or 0),
                    provider=str(item.get("provider") or ""),
                    raw_description=str(item.get("raw_description") or item.get("title") or ""),
                    magnet=str(item.get("magnet") or ""),
                )
                scored_queue.append(score_candidate(tc, runtime_minutes=runtime_minutes, require_seeders=False))

            self._update_job(
                job_id,
                status="racing",
                message=f"מאתר את הטורנט היציב ביותר להורדה מלאה (מתוך {len(scored_queue)} מועמדים)...",
            )

            prepared: PreparedStream = self.race_fn(
                ranked_candidates=scored_queue,
                client=self.ts_client,
                runtime_minutes=runtime_minutes,
                cancel_event=cancel_ev,
            )
            active_hash = prepared.info_hash
            with self._lock:
                self._active_hashes[job_id] = active_hash

            if cancel_ev.is_set():
                return

            # 2. Re-check disk space with exact resolved file size
            exact_size = int(prepared.file_size_bytes or 0)
            ok_space, reason, _dest_root = self.local_media.check_space_for_download(media_type, exact_size)
            if not ok_space:
                raise RuntimeError(reason)

            ext = Path(prepared.file_name).suffix.lower() or ".mkv"
            if ext not in (".mkv", ".mp4", ".m4v", ".ts", ".mov"):
                ext = ".mkv"
            target_path = self.local_media.build_target_path(
                title=title,
                imdb_id=imdb_id,
                media_type=media_type,
                year=year,
                season=season,
                episode=episode,
                ext=ext,
            )
            if not self.local_media.is_within_mapped_dirs(target_path):
                raise RuntimeError("יעד ההורדה חורג מהתיקיות הממופות המותרות.")

            target_path.parent.mkdir(parents=True, exist_ok=True)
            part_path = target_path.with_suffix(target_path.suffix + ".part")

            self._update_job(
                job_id,
                status="downloading",
                info_hash=active_hash,
                source_title=prepared.file_name,
                target_path=str(target_path),
                part_path=str(part_path),
                total_bytes=exact_size,
                message=f"מוריד אל הכונן המקומי: {prepared.file_name[:48]}...",
            )

            # 3. Resumable HTTP stream download from TorrServer into `.part`
            self._download_stream_resumable(
                job_id=job_id,
                url=prepared.stream_url,
                part_path=part_path,
                expected_size=exact_size,
                cancel_ev=cancel_ev,
            )

            if cancel_ev.is_set():
                return

            # 4. Atomic rename `.part` -> final file & ffprobe/Q80T validation
            self._update_job(
                job_id,
                status="validating",
                speed_bps=0.0,
                eta_sec=0.0,
                message="מאמת תקינות קובץ ותאימות Samsung QE65Q80T (ffprobe)...",
            )
            part_path.replace(target_path)

            rec = self.local_media.register_file(
                file_path=target_path,
                imdb_id=imdb_id,
                media_type=media_type,
                title=title,
                year=year,
                season=season,
                episode=episode,
                source="downloaded",
                validate=True,
            )
            if not rec.get("q80t_compatible"):
                raise RuntimeError(
                    f"הקובץ שירד אינו תקין או אינו תואם QE65Q80T: {rec.get('incompat_reason') or 'validation failed'}"
                )

            # Free TorrServer RAM immediately once safely on disk
            if active_hash:
                self.ts_client.remove_torrent(active_hash)
                active_hash = ""

            completed_job = self._update_job(
                job_id,
                event_type="completed",
                status="completed",
                downloaded_bytes=int(rec.get("size_bytes") or exact_size),
                total_bytes=int(rec.get("size_bytes") or exact_size),
                speed_bps=0.0,
                eta_sec=0.0,
                local_media_id=int(rec["id"]),
                completed_at=time.time(),
                message="ההורדה הושלמה — הקובץ מאומת ומוכן לניגון מיידי מהכונן!",
            )
            dl_logger.info("Download job %s completed -> %s", job_id, target_path)

            if completed_job:
                self._notify_completion(completed_job)

            # 5. Non-blocking lean thumbnail sprite generation for Netflix-style Seek preview
            if self.generate_thumbs_on_complete and rec.get("id"):
                threading.Thread(
                    target=self.local_media.generate_seek_thumbnails,
                    args=(int(rec["id"]),),
                    daemon=True,
                ).start()

        except InterruptedError:
            dl_logger.info("Download job %s interrupted/cancelled", job_id)
        except FailFastError as exc:
            self._update_job(
                job_id,
                event_type="error",
                status="error",
                error=exc.reason,
                message="לא נמצא טורנט זמין להורדה",
                speed_bps=0.0,
                eta_sec=0.0,
            )
        except Exception as exc:
            dl_logger.error("Download job %s failed: %s", job_id, exc)
            self._update_job(
                job_id,
                event_type="error",
                status="error",
                error=str(exc),
                message=f"שגיאה בהורדה: {exc}",
                speed_bps=0.0,
                eta_sec=0.0,
            )
        finally:
            if active_hash:
                try:
                    self.ts_client.remove_torrent(active_hash)
                except Exception:
                    pass
            with self._lock:
                self._cancel_events.pop(job_id, None)
                self._active_hashes.pop(job_id, None)

    def _download_stream_resumable(
        self,
        job_id: str,
        url: str,
        part_path: Path,
        expected_size: int,
        cancel_ev: threading.Event,
        max_retries: int = 5,
        chunk_size: int = 512 * 1024,
    ) -> None:
        """Download HTTP stream into `part_path`, automatically resuming via HTTP Range on drops."""
        retries = 0
        while not cancel_ev.is_set():
            offset = part_path.stat().st_size if part_path.is_file() else 0
            if expected_size > 0 and offset >= expected_size:
                return

            headers = {"User-Agent": "smart-media-downloader/1.0"}
            if offset > 0:
                headers["Range"] = f"bytes={offset}-"

            req = urllib.request.Request(url, headers=headers)
            try:
                with urllib.request.urlopen(req, timeout=45.0) as resp:
                    status_code = getattr(resp, "status", 200)
                    # If server ignored Range (200 instead of 206), restart from 0 cleanly
                    if offset > 0 and status_code == 200:
                        offset = 0
                        mode = "wb"
                    else:
                        mode = "ab" if offset > 0 else "wb"

                    cl = resp.headers.get("Content-Length")
                    total_bytes = expected_size
                    if cl and cl.isdigit():
                        inferred = offset + int(cl)
                        if total_bytes <= 0 or abs(inferred - total_bytes) < 1024 * 1024:
                            total_bytes = inferred

                    downloaded = offset
                    t_last = time.monotonic()
                    bytes_since_last = 0

                    with open(part_path, mode) as fh:
                        while not cancel_ev.is_set():
                            chunk = resp.read(chunk_size)
                            if not chunk:
                                break
                            fh.write(chunk)
                            n = len(chunk)
                            downloaded += n
                            bytes_since_last += n

                            now = time.monotonic()
                            dt = now - t_last
                            if dt >= 1.0:
                                speed_bps = bytes_since_last / max(dt, 0.01)
                                rem = max(0, total_bytes - downloaded) if total_bytes > 0 else 0
                                eta_sec = (rem / speed_bps) if (rem > 0 and speed_bps > 1024.0) else 0.0
                                self._update_job(
                                    job_id,
                                    downloaded_bytes=downloaded,
                                    total_bytes=total_bytes,
                                    speed_bps=speed_bps,
                                    eta_sec=eta_sec,
                                )
                                t_last = now
                                bytes_since_last = 0

                    if cancel_ev.is_set():
                        raise InterruptedError("Cancelled by user")

                    # Final progress flush
                    self._update_job(
                        job_id,
                        downloaded_bytes=downloaded,
                        total_bytes=total_bytes or downloaded,
                    )

                    if total_bytes <= 0 or downloaded >= total_bytes:
                        return
                    # Incomplete stream drop — retry from current offset!
                    retries += 1
                    if retries > max_retries:
                        raise RuntimeError(
                            f"ההורדה נקטעה ב-{downloaded}/{total_bytes} בתים לאחר {max_retries} ניסיונות המשך."
                        )
                    time.sleep(min(2.0 * retries, 6.0))

            except InterruptedError:
                raise
            except Exception as exc:
                if cancel_ev.is_set():
                    raise InterruptedError("Cancelled by user")
                retries += 1
                if retries > max_retries:
                    raise RuntimeError(f"כשל בהורדה לאחר {max_retries} ניסיונות: {exc}") from exc
                dl_logger.warning("Download job %s retry %d/%d after error: %s", job_id, retries, max_retries, exc)
                self._update_job(
                    job_id,
                    message=f"מתחבר מחדש להמשך הורדה (ניסיון {retries}/{max_retries})...",
                    speed_bps=0.0,
                )
                time.sleep(min(2.0 * retries, 6.0))
