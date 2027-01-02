"""Stateful Playback Manager with Live Telemetry Pub/Sub for Phase 4 Mobile Web App.

Coordinates:
- Cancelling/cleaning up previous sessions safely
- Downloading selected Hebrew .srt subtitles
- TorrServer RAM Pre-buffer + Fail-Fast with real-time telemetry broadcast
- Fast ffprobe + Audio-Only Remux / Direct Play decision
- Auto-WoL (only if TV is asleep) + DLNA casting & remote controls (Play/Pause/Seek/Stop)
"""

from __future__ import annotations

import json
import queue
import socket
import tempfile
import threading
import time
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional

from app_logger import get_logger
from audio_proxy import format_dlna_time, parse_dlna_time
from config import Config

logger = get_logger("playback")
from dlna_client import DLNAClient, discover_ssdp, fetch_control_url
from history_store import HistoryStore
from local_media import LocalMediaIndex
from media_probe import PlaybackDecision, decide_playback, probe_media
from media_server import MediaServer, guess_mime_type
from p2p_engine import (
    FailFastError,
    PreparedStream,
    TelemetrySnapshot,
    TorrServerClient,
    prepare_stream_with_fail_fast,
    race_candidate_wave,
    select_video_file,
)
from quality_scorer import ScoredCandidate, TorrentCandidate, score_candidate
from subtitles import (
    SubtitleCandidate,
    apply_subtitle_timing,
    download_subtitle,
    estimate_audio_subtitle_offset,
    fetch_and_download_hebrew_subtitle,
    write_blank_subtitle,
    write_shifted_subtitle,
)
from tv_control import get_tv_info, wake_on_lan


def _safe_parse_time(time_str: str) -> float:
    if not time_str or time_str in ("NOT_IMPLEMENTED", "None"):
        return 0.0
    try:
        return parse_dlna_time(time_str)
    except Exception:
        return 0.0


def build_adaptive_fallback_queue(
    candidates: List[Dict[str, Any]],
    runtime_minutes: float = 120.0,
    max_attempts: int = 20,
) -> List[Dict[str, Any]]:
    """Order fallback queue so we don't get stuck grinding through 8 consecutive 85GB Remuxes.

    Keeps the top 2 highest-scored picks first (respecting user's choice), then
    interleaves practical high-seeder 4K/1080p streams (<= 35 Mbps) ahead of
    remaining mega-Remuxes so playback starts quickly even on moderate P2P speeds.
    """
    if len(candidates) <= 2:
        return list(candidates[:max_attempts])

    def _est_mbps(item: Dict[str, Any]) -> float:
        size = int(item.get("size_bytes") or 0)
        if size <= 0 or runtime_minutes <= 0:
            return 0.0
        return (size * 8.0) / (runtime_minutes * 60.0 * 1_000_000.0)

    head = list(candidates[:2])
    rest = list(candidates[2:])

    practical = [c for c in rest if _est_mbps(c) <= 35.0]
    heavy = [c for c in rest if _est_mbps(c) > 35.0]

    # Sort practical fallback tier by (4K preference, high seeders, quality score)
    practical.sort(
        key=lambda c: (
            1 if (c.get("tags") or {}).get("resolution") == "2160p" else 0,
            min(int(c.get("seeders") or 0), 300),
            float(c.get("score") or 0.0),
        ),
        reverse=True,
    )

    ordered = head + practical + heavy
    return ordered[:max_attempts]


class PlaybackManager:
    """Thread-safe controller for the active smart-media TV streaming session."""

    def __init__(
        self,
        config: Optional[Config] = None,
        history_store: Optional[HistoryStore] = None,
        local_media: Optional[LocalMediaIndex] = None,
        download_manager: Optional[Any] = None,
    ) -> None:
        self.config = config or Config()
        self.history_store = history_store or HistoryStore()
        self.local_media = local_media
        self.download_manager = download_manager
        self.ts_client = TorrServerClient(base_url=self.config.torrserver_url)

        self._lock = threading.RLock()
        self._subscribers: List[queue.Queue] = []

        self._worker_thread: Optional[threading.Thread] = None
        self._cancel_event = threading.Event()
        self._session_id: int = 0

        self._media_server: Optional[MediaServer] = None
        self._dlna_client: Optional[DLNAClient] = None
        self._active_hash: Optional[str] = None
        self._active_hash_shared_with_download: bool = False
        self._sub_tmpdir: Optional[tempfile.TemporaryDirectory] = None
        self._active_cast_meta: Optional[Dict[str, Any]] = None
        self._subtitle_switch_event = threading.Event()
        self._seek_grace_until: float = 0.0
        self._sub_version: int = 0
        self._explicit_restart: bool = False
        self._manual_seek_happened: bool = False

        self._state: Dict[str, Any] = self._idle_state()

    def _idle_state(self) -> Dict[str, Any]:
        return {
            "session_id": self._session_id,
            "status": "idle",
            "title": "",
            "imdb_id": "",
            "year": "",
            "poster": "",
            "media_type": "movie",
            "season": None,
            "episode": None,
            "candidate": None,
            "subtitle": None,
            "telemetry": None,
            "wave_info": None,
            "wave_telemetry": [],
            "playback": {
                "transport_state": "STOPPED",
                "transport_status": "OK",
                "rel_time": "0:00:00",
                "rel_time_sec": 0.0,
                "duration": "0:00:00",
                "duration_sec": 0.0,
                "audio_mode": "",
                "audio_reason": "",
                "video_info": "",
                "is_local": False,
                "local_media_id": None,
                "thumb_meta": None,
            },
            "error": "",
            "logs": [],
            "updated_at": time.time(),
        }

    def get_state(self) -> Dict[str, Any]:
        with self._lock:
            return {
                **self._state,
                "playback": dict(self._state["playback"]),
                "wave_telemetry": list(self._state.get("wave_telemetry") or []),
                "logs": list(self._state["logs"]),
            }

    def subscribe(self) -> queue.Queue:
        q: queue.Queue = queue.Queue(maxsize=64)
        with self._lock:
            self._subscribers.append(q)
            initial = self.get_state()
        q.put_nowait(initial)
        return q

    def unsubscribe(self, q: queue.Queue) -> None:
        with self._lock:
            if q in self._subscribers:
                self._subscribers.remove(q)

    def _broadcast(self) -> None:
        snap = self.get_state()
        with self._lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                q.put_nowait(snap)
            except queue.Full:
                try:
                    q.get_nowait()
                    q.put_nowait(snap)
                except Exception:
                    pass

    def _update_state(self, log_msg: Optional[str] = None, **kwargs: Any) -> None:
        with self._lock:
            for k, v in kwargs.items():
                if k == "playback" and isinstance(v, dict):
                    self._state["playback"].update(v)
                else:
                    self._state[k] = v
            if log_msg:
                logs = self._state["logs"]
                logs.append({"ts": time.strftime("%H:%M:%S"), "msg": log_msg})
                if len(logs) > 120:
                    del logs[:-120]
                if kwargs.get("status") == "error":
                    logger.error("[s=%s] %s", self._state.get("session_id"), log_msg)
                else:
                    logger.info("[s=%s] %s", self._state.get("session_id"), log_msg)
            self._state["updated_at"] = time.time()
        self._broadcast()

    def _cleanup_resources(self, stop_tv: bool = False) -> None:
        with self._lock:
            dlna = self._dlna_client
            srv = self._media_server
            active_hash = self._active_hash
            shared_with_dl = self._active_hash_shared_with_download
            sub_dir = self._sub_tmpdir
            self._dlna_client = None
            self._media_server = None
            self._active_hash = None
            self._active_hash_shared_with_download = False
            self._sub_tmpdir = None
            self._active_cast_meta = None

        if stop_tv and dlna is not None:
            try:
                dlna.stop()
            except Exception:
                pass
        if srv is not None:
            try:
                srv.stop()
            except Exception:
                pass
        if active_hash:
            still_downloading = shared_with_dl or (
                self.download_manager is not None
                and self.download_manager.is_hash_active_in_download(active_hash)
            )
            if not still_downloading:
                try:
                    self.ts_client.remove_torrent(active_hash)
                except Exception:
                    pass
            else:
                logger.info("Keeping TorrServer hash %s alive for active background download", active_hash[:12])
        if sub_dir is not None:
            try:
                sub_dir.cleanup()
            except Exception:
                pass

    def _can_rewind_saved_progress(self, cur_rel_sec: float) -> bool:
        """Allow overwriting a further saved position only after manual seek or explicit 'Watch from Start'."""
        with self._lock:
            return bool(self._manual_seek_happened or self._explicit_restart)

    def _save_current_progress(
        self,
        force: bool = False,
        min_pos_sec: float = 0.0,
        preserve_further: bool = False,
        explicit_pos_sec: Optional[float] = None,
    ) -> None:
        with self._lock:
            st = self._state
            imdb_id = str(st.get("imdb_id") or "")
            if not imdb_id:
                return
            pb = st.get("playback") or {}
            base_pos = float(explicit_pos_sec) if explicit_pos_sec is not None else float(pb.get("rel_time_sec") or 0.0)
            pos = max(base_pos, float(min_pos_sec))
            dur = float(pb.get("duration_sec") or 0.0)
            if not force and pos < 15.0:
                return
            title = str(st.get("title") or imdb_id)
            year = str(st.get("year") or "")
            poster = str(st.get("poster") or "")
            media_type = str(st.get("media_type") or "movie")
            season = st.get("season")
            episode = st.get("episode")
            info_hash = str(self._active_hash or "")
            cand = st.get("candidate") or {}
            cast_meta = self._active_cast_meta or {}
            last_torrent = None
            if info_hash:
                last_torrent = {
                    "info_hash": info_hash,
                    "title": str(cand.get("title") or ""),
                    "size_bytes": int(cast_meta.get("file_size_bytes") or 0),
                    "size_gb": float(cand.get("size_gb") or 0.0),
                    "seeders": int(cand.get("seeders") or 0),
                    "provider": str(cand.get("provider") or ""),
                    "resolution": str(cand.get("resolution") or ""),
                    "hdr": list(cand.get("hdr") or []),
                    "audio_codec": str(cand.get("audio_codec") or ""),
                    "needs_audio_remux": bool(cand.get("needs_audio_remux", False)),
                    "file_idx": cast_meta.get("file_idx"),
                    "magnet": str(cast_meta.get("magnet") or f"magnet:?xt=urn:btih:{info_hash}"),
                }

        try:
            self.history_store.upsert_progress(
                imdb_id=imdb_id,
                title=title,
                media_type=media_type,
                season=season,
                episode=episode,
                year=year,
                poster=poster,
                position_sec=pos,
                duration_sec=dur,
                last_info_hash=info_hash,
                last_torrent=last_torrent,
                source="local",
                preserve_further_progress=preserve_further,
            )
        except Exception:
            pass

    def start_playback(
        self,
        title: str,
        imdb_id: str,
        candidates: List[Dict[str, Any]],
        year: str = "",
        poster: str = "",
        media_type: str = "movie",
        season: Optional[int] = None,
        episode: Optional[int] = None,
        runtime_minutes: float = 120.0,
        subtitle_mode: str = "auto",  # "auto" | "none" | "custom"
        subtitle_url: str = "",
        subtitle_name: str = "",
        prebuffer_mb: float = 35.0,
        fail_fast_sec: float = 16.0,
        auto_fallback: bool = True,
        resume_from_sec: Optional[float] = None,
        from_start: bool = False,
        max_attempts: int = 20,
        direct_local_file: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Cancel any active stream and begin preparing & casting in a background worker."""
        has_local_hit = False
        has_active_dl = False
        if direct_local_file:
            if not Path(direct_local_file).is_file():
                raise ValueError(f"Local media file not found: {direct_local_file}")
            has_local_hit = True
        elif not candidates and self.local_media is not None:
            has_local_hit = (
                self.local_media.find_local_media(
                    imdb_id=imdb_id,
                    title=title,
                    media_type=media_type,
                    season=season,
                    episode=episode,
                    scan_if_missing=True,
                )
                is not None
            )
        if not candidates and not has_local_hit and self.download_manager is not None:
            dl_hit = self.download_manager.find_active_download(
                imdb_id=imdb_id,
                media_type=media_type,
                season=season,
                episode=episode,
            )
            has_active_dl = bool(dl_hit and dl_hit.get("info_hash"))
        if not candidates and not has_local_hit and not has_active_dl:
            raise ValueError("At least one torrent candidate is required.")

        # Stop previous session cleanly first
        self.stop(notify_idle=False)

        # Auto-resolve saved Continue Watching position when caller omitted resume_from_sec
        # (unless from_start=True was explicitly requested).
        effective_resume = 0.0
        auto_resumed = False
        explicit_restart = bool(from_start)
        if from_start:
            effective_resume = 0.0
        elif resume_from_sec is not None:
            effective_resume = max(0.0, float(resume_from_sec))
        elif imdb_id:
            try:
                saved = self.history_store.get_item_progress(
                    imdb_id=imdb_id,
                    media_type=media_type,
                    season=season,
                    episode=episode,
                )
                if (
                    saved
                    and not saved.get("completed")
                    and float(saved.get("position_sec") or 0.0) >= 15.0
                    and (
                        float(saved.get("duration_sec") or 0.0) == 0.0
                        or float(saved.get("progress_pct") or 0.0) < 92.0
                    )
                ):
                    effective_resume = float(saved["position_sec"])
                    auto_resumed = True
            except Exception:
                pass

        with self._lock:
            self._session_id += 1
            sid = self._session_id
            self._cancel_event = threading.Event()
            cancel_ev = self._cancel_event
            self._explicit_restart = explicit_restart
            self._manual_seek_happened = False
            self._state = self._idle_state()
            self._state.update(
                {
                    "session_id": sid,
                    "status": "starting",
                    "title": title,
                    "imdb_id": imdb_id,
                    "year": year,
                    "poster": poster,
                    "media_type": media_type,
                    "season": season,
                    "episode": episode,
                }
            )

        start_msg = (
            f"מתחיל הזרמה עבור {title} (המשך אוטומטי מ-{format_dlna_time(effective_resume)})..."
            if auto_resumed
            else f"מתחיל הזרמה עבור {title}..."
        )
        self._update_state(log_msg=start_msg)

        worker = threading.Thread(
            target=self._run_session,
            kwargs={
                "session_id": sid,
                "cancel_ev": cancel_ev,
                "title": title,
                "imdb_id": imdb_id,
                "year": year,
                "media_type": media_type,
                "season": season,
                "episode": episode,
                "runtime_minutes": runtime_minutes,
                "candidates": candidates,
                "subtitle_mode": subtitle_mode,
                "subtitle_url": subtitle_url,
                "subtitle_name": subtitle_name,
                "prebuffer_mb": prebuffer_mb,
                "fail_fast_sec": fail_fast_sec,
                "auto_fallback": auto_fallback,
                "resume_from_sec": effective_resume,
                "max_attempts": max_attempts,
                "direct_local_file": direct_local_file,
            },
            daemon=True,
        )
        with self._lock:
            self._worker_thread = worker
        worker.start()
        return self.get_state()

    def _run_session(
        self,
        session_id: int,
        cancel_ev: threading.Event,
        title: str,
        imdb_id: str,
        year: str,
        media_type: str,
        season: Optional[int],
        episode: Optional[int],
        runtime_minutes: float,
        candidates: List[Dict[str, Any]],
        subtitle_mode: str,
        subtitle_url: str,
        subtitle_name: str,
        prebuffer_mb: float,
        fail_fast_sec: float,
        auto_fallback: bool,
        resume_from_sec: float = 0.0,
        max_attempts: int = 20,
        direct_local_file: Optional[str] = None,
    ) -> None:
        try:
            # 1. Download Hebrew subtitles
            srt_path: Optional[Path] = None
            if subtitle_mode != "none" and not cancel_ev.is_set():
                self._update_state(status="subtitles", log_msg="מוריד כתוביות בעברית (.srt)...")
                sub_tmpdir = tempfile.TemporaryDirectory(prefix="smart_media_web_subs_")
                with self._lock:
                    self._sub_tmpdir = sub_tmpdir
                try:
                    if subtitle_mode == "custom" and subtitle_url:
                        cand = SubtitleCandidate(
                            sub_id="custom",
                            lang="heb",
                            url=subtitle_url,
                            release_name=subtitle_name or "Hebrew",
                        )
                        srt_path = download_subtitle(cand, Path(sub_tmpdir.name), filename_stem=imdb_id or "movie")
                    elif imdb_id:
                        first_title = str(candidates[0].get("title") or title) if candidates else title
                        srt_path = fetch_and_download_hebrew_subtitle(
                            imdb_id=imdb_id,
                            dest_dir=Path(sub_tmpdir.name),
                            media_type=media_type,
                            season=season,
                            episode=episode,
                            release_hint=first_title,
                            filename_stem=imdb_id,
                            api_key=self.config.opensubtitles_api_key or None,
                        )
                    if srt_path:
                        self._update_state(
                            subtitle={
                                "name": subtitle_name or srt_path.name,
                                "lang": "heb",
                                "url": subtitle_url or "",
                                "offset_sec": 0.0,
                                "is_off": False,
                                "size_bytes": srt_path.stat().st_size,
                            },
                            log_msg=f"כתוביות עברית מוכנות ({srt_path.stat().st_size // 1024} KB)",
                        )
                    else:
                        self._update_state(
                            subtitle={"name": "כבוי (Off)", "lang": "none", "url": "", "offset_sec": 0.0, "is_off": True},
                            log_msg="לא נמצאו כתוביות בעברית — ממשיך ללא כתוביות",
                        )
                except Exception as exc:
                    self._update_state(log_msg=f"שגיאה בהורדת כתוביות ({exc}) — ממשיך ללא כתוביות")
            elif subtitle_mode == "none":
                self._update_state(
                    subtitle={"name": "כבוי (Off)", "lang": "none", "url": "", "offset_sec": 0.0, "is_off": True}
                )

            if cancel_ev.is_set():
                return

            # 1b. Local Disk Fast-Path: if a valid Q80T-compatible local file already exists
            #     in mapped movies/series folders, cancel P2P completely & stream directly from disk!
            local_file_path: Optional[Path] = None
            local_media_id: Optional[int] = None
            local_thumb_meta: Optional[Dict[str, Any]] = None
            prepared: Optional[PreparedStream] = None
            duration_sec = runtime_minutes * 60.0
            decision = PlaybackDecision(mode="passthrough", reason="Direct Play passthrough")
            video_desc = ""
            last_err = ""

            local_hit: Optional[Dict[str, Any]] = None
            if direct_local_file:
                dp = Path(direct_local_file)
                if dp.is_file():
                    local_hit = {
                        "id": None,
                        "file_path": str(dp),
                        "exists": True,
                        "hdr_type": "",
                        "audio_codec": "",
                    }
            elif self.local_media is not None:
                local_hit = self.local_media.find_local_media(
                    imdb_id=imdb_id,
                    title=title,
                    media_type=media_type,
                    season=season,
                    episode=episode,
                    scan_if_missing=True,
                )

            if local_hit is not None and local_hit.get("exists"):
                cand_local_path = Path(str(local_hit["file_path"]))
                self._update_state(
                    status="probing",
                    log_msg=f"💾 נמצא קובץ מקומי מאומת ({cand_local_path.name}) — מנגן ישירות מהכונן!",
                )
                try:
                    media_info = probe_media(cand_local_path, timeout=10.0)
                    if media_info.duration_sec > 0 and media_info.duration_sec < 12 * 3600:
                        duration_sec = media_info.duration_sec
                    decision = decide_playback(media_info)
                    if media_info.video:
                        video_desc = f"{media_info.video.codec_name.upper()} {media_info.video.width}x{media_info.video.height}"
                    local_file_path = cand_local_path
                    if local_hit.get("id") is not None and self.local_media is not None:
                        local_media_id = int(local_hit["id"])
                        meta_path = self.local_media.thumbs_dir / f"media_{local_media_id}.json"
                        if meta_path.is_file():
                            try:
                                local_thumb_meta = json.loads(meta_path.read_text(encoding="utf-8"))
                                local_thumb_meta["image_url"] = f"/api/local/thumbs/{local_media_id}.jpg"
                            except Exception:
                                local_thumb_meta = None
                        else:
                            # Kick off lean keyframe sprite generation in background (local disk ONLY)
                            threading.Thread(
                                target=self.local_media.generate_seek_thumbnails,
                                args=(local_media_id,),
                                daemon=True,
                            ).start()

                    fsize = cand_local_path.stat().st_size
                    prepared = PreparedStream(
                        info_hash="",
                        file_id=0,
                        file_name=cand_local_path.name,
                        file_size_bytes=fsize,
                        stream_url=str(cand_local_path),
                        telemetry=TelemetrySnapshot(
                            info_hash="local",
                            title=cand_local_path.name,
                            file_size_bytes=fsize,
                            phase="local",
                            message="Direct Local Disk Playback",
                        ),
                        candidate=None,
                    )
                    self._update_state(
                        candidate={
                            "attempt": 1,
                            "total_attempts": 1,
                            "title": f"💾 {cand_local_path.name}",
                            "info_hash": "",
                            "size_gb": round(fsize / (1024 ** 3), 2),
                            "seeders": 0,
                            "provider": "Local Disk",
                            "score": 999,
                            "resolution": f"{media_info.video.height}p" if media_info.video else "",
                            "hdr": [local_hit.get("hdr_type")] if local_hit.get("hdr_type") else [],
                            "audio_codec": local_hit.get("audio_codec") or (media_info.audio_streams[0].codec_name if media_info.audio_streams else ""),
                            "needs_audio_remux": decision.mode == "audio_remux",
                            "is_local": True,
                        },
                        playback={
                            "duration": format_dlna_time(duration_sec),
                            "duration_sec": duration_sec,
                            "audio_mode": decision.mode,
                            "audio_reason": decision.reason,
                            "video_info": video_desc,
                            "is_local": True,
                            "local_media_id": local_media_id,
                            "thumb_meta": local_thumb_meta,
                        },
                        log_msg=f"💾 זיהוי מקומי: {video_desc} | מצב אודיו: {decision.mode}",
                    )
                except Exception as loc_exc:
                    logger.warning("[s=%s] Local file probe failed (%s), falling back to P2P", session_id, loc_exc)
                    local_file_path = None
                    local_media_id = None
                    prepared = None

            # 1c. Active Background Download Fast-Path: if this title/episode is currently
            #     downloading to the server, reuse its live TorrServer swarm immediately (zero race!)
            #     without ever dropping it from TorrServer when playback stops!
            if prepared is None and self.download_manager is not None and imdb_id:
                active_dl = self.download_manager.find_active_download(
                    imdb_id=imdb_id,
                    media_type=media_type,
                    season=season,
                    episode=episode,
                )
                if active_dl is not None:
                    dl_pct = active_dl.get("pct", 0)
                    dl_speed = active_dl.get("speed_mbs", 0)
                    dl_hash = str(active_dl.get("info_hash") or "").strip().lower()
                    if dl_hash:
                        self._update_state(
                            status="probing",
                            log_msg=(
                                f"⬇ זוהתה הורדה פעילה בשרת ({dl_pct}% • {dl_speed} MB/s) — "
                                "מדלג על מרוץ הטורנטים ומזרים ישירות מהטורנט שכבר מוריד!"
                            ),
                        )
                        try:
                            ti = self.ts_client.get_torrent(dl_hash)
                            fstats = ti.get("file_stats") or []
                            sel = select_video_file(
                                fstats,
                                preferred_filename=str(active_dl.get("source_title") or title),
                            )
                            if sel is not None:
                                fid, fname, flen = sel
                                s_url = self.ts_client.stream_url(dl_hash, fid, fname)
                                media_info = probe_media(s_url, timeout=10.0)
                                if media_info.duration_sec > 0:
                                    duration_sec = media_info.duration_sec
                                decision = decide_playback(media_info)
                                if media_info.video:
                                    video_desc = f"{media_info.video.codec_name.upper()} {media_info.video.width}x{media_info.video.height}"
                                with self._lock:
                                    self._active_hash = dl_hash
                                    self._active_hash_shared_with_download = True
                                prepared = PreparedStream(
                                    info_hash=dl_hash,
                                    file_id=fid,
                                    file_name=fname,
                                    file_size_bytes=flen,
                                    stream_url=s_url,
                                    telemetry=TelemetrySnapshot(
                                        info_hash=dl_hash,
                                        title=fname,
                                        active_peers=int(ti.get("active_peers") or 0),
                                        connected_seeders=int(ti.get("connected_seeders") or 0),
                                        total_peers=int(ti.get("total_peers") or 0),
                                        download_speed_bps=float(ti.get("download_speed") or 0.0),
                                        file_size_bytes=flen,
                                        phase="streaming",
                                        message=f"Shared with active download ({dl_pct}%)",
                                    ),
                                    candidate=None,
                                )
                                self._update_state(
                                    candidate={
                                        "attempt": 1,
                                        "total_attempts": 1,
                                        "title": f"⬇ {fname} (בהורדה {dl_pct}%)",
                                        "info_hash": dl_hash,
                                        "size_gb": round(flen / (1024 ** 3), 2),
                                        "seeders": int(ti.get("connected_seeders") or 0),
                                        "provider": "Active Download",
                                        "score": 950,
                                        "resolution": f"{media_info.video.height}p" if media_info.video else "",
                                        "hdr": [],
                                        "audio_codec": "",
                                        "needs_audio_remux": decision.mode == "audio_remux",
                                        "from_active_download": True,
                                    },
                                    playback={
                                        "duration": format_dlna_time(duration_sec),
                                        "duration_sec": duration_sec,
                                        "audio_mode": decision.mode,
                                        "audio_reason": decision.reason,
                                        "video_info": video_desc,
                                        "active_download_pct": dl_pct,
                                    },
                                    log_msg=f"⬇ זיהוי מהטורנט הפעיל: {video_desc} | מצב אודיו: {decision.mode}",
                                )
                        except Exception as dl_exc:
                            logger.warning("[s=%s] Active-download handoff fallback to P2P: %s", session_id, dl_exc)
                    else:
                        self._update_state(
                            log_msg=f"⬇ שים לב: הכותר כרגע בהורדה ברקע ({active_dl.get('status')}) — מתחיל הזרמה במקביל..."
                        )

            # 2. Apply fresh local torrent_health penalties/boosts (only if no valid local file)
            if prepared is None:
                health_map = self.history_store.get_torrent_health_map(
                    [str(c.get("info_hash") or "").lower() for c in candidates]
                )
                adjusted_candidates: List[Dict[str, Any]] = []
                for item in candidates:
                    copy_item = dict(item)
                    ih = str(copy_item.get("info_hash") or "").lower()
                    h = health_map.get(ih)
                    if h and h.get("score_delta"):
                        copy_item["score"] = round(float(copy_item.get("score") or 0.0) + float(h["score_delta"]), 2)
                        copy_item["_crash_count"] = int(h.get("crash_count") or 0)
                        copy_item["_ff_count"] = int(h.get("fail_fast_count") or 0)
                    else:
                        copy_item["_crash_count"] = 0
                        copy_item["_ff_count"] = 0
                    adjusted_candidates.append(copy_item)

                if auto_fallback:
                    # Strictly push crashed torrents to the very end, then sort by adjusted score
                    adjusted_candidates.sort(
                        key=lambda c: (
                            0 if c["_crash_count"] == 0 else -1,
                            0 if c["_ff_count"] < 2 else -1,
                            float(c.get("score") or 0.0),
                        ),
                        reverse=True,
                    )
                    queue_items = build_adaptive_fallback_queue(
                        adjusted_candidates,
                        runtime_minutes=runtime_minutes,
                        max_attempts=max(1, min(max_attempts, 24)),
                    )
                else:
                    queue_items = adjusted_candidates[:1]

                scored_queue: List[ScoredCandidate] = []
                for item in queue_items:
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

                wave_size = 3 if auto_fallback and len(scored_queue) > 1 else 1
                total_attempts = len(scored_queue)

                for wave_start in range(0, total_attempts, wave_size):
                    if cancel_ev.is_set():
                        return

                    wave = scored_queue[wave_start : wave_start + wave_size]
                    wave_no = (wave_start // wave_size) + 1
                    total_waves = (total_attempts + wave_size - 1) // wave_size
                    lead = wave[0]

                    self._update_state(
                        status="prebuffering",
                        wave_info={
                            "wave_no": wave_no,
                            "total_waves": total_waves,
                            "wave_size": len(wave),
                            "total_attempts": total_attempts,
                        },
                        wave_telemetry=[
                            {
                                "slot": idx + 1,
                                "rank": wave_start + idx + 1,
                                "info_hash": sc.candidate.info_hash.lower(),
                                "hash_short": sc.candidate.info_hash.lower()[:8],
                                "title": sc.candidate.title,
                                "size_gb": round(sc.size_gb, 1),
                                "resolution": sc.tags.resolution,
                                "hdr": "+".join(sc.tags.hdr_formats) if sc.tags.hdr_formats else "SDR",
                                "audio_codec": sc.tags.audio_codec,
                                "needs_audio_remux": sc.tags.needs_audio_remux,
                                "provider": sc.candidate.provider,
                                "seeders_adv": sc.candidate.seeders,
                                "active_peers": 0,
                                "connected_seeders": 0,
                                "total_peers": 0,
                                "download_speed_mbps": 0.0,
                                "download_speed_mbs": 0.0,
                                "required_bitrate_mbps": round(sc.tags.estimated_bitrate_mbps, 2),
                                "preloaded_bytes": 0,
                                "target_prebuffer_bytes": int(prebuffer_mb * 1024 * 1024),
                                "prebuffer_pct": 0.0,
                                "elapsed_sec": 0.0,
                                "phase": "metadata",
                                "is_winner": False,
                                "is_leader": False,
                            }
                            for idx, sc in enumerate(wave)
                        ],
                        candidate={
                            "attempt": wave_start + 1,
                            "total_attempts": total_attempts,
                            "title": lead.candidate.title,
                            "info_hash": lead.candidate.info_hash,
                            "size_gb": round(lead.size_gb, 2),
                            "seeders": lead.candidate.seeders,
                            "provider": lead.candidate.provider,
                            "score": lead.score,
                            "resolution": lead.tags.resolution,
                            "hdr": lead.tags.hdr_formats,
                            "audio_codec": lead.tags.audio_codec,
                            "needs_audio_remux": lead.tags.needs_audio_remux,
                        },
                        log_msg=(
                            f"גל #{wave_no}/{total_waves}: בודק {len(wave)} טורנטים במקביל "
                            f"(#{wave_start + 1}–#{wave_start + len(wave)} מתוך {total_attempts})..."
                        ),
                    )

                    def _on_telem(snap: TelemetrySnapshot) -> None:
                        if cancel_ev.is_set():
                            raise InterruptedError("Cancelled by user")
                        # Stored under lock; broadcast atomically together with wave_telemetry below
                        with self._lock:
                            self._state["telemetry"] = snap.to_dict()

                    def _on_wave_telem(items: List[dict]) -> None:
                        if cancel_ev.is_set():
                            raise InterruptedError("Cancelled by user")
                        self._update_state(wave_telemetry=items)

                    try:
                        candidate_prepared = race_candidate_wave(
                            wave=wave,
                            client=self.ts_client,
                            runtime_minutes=runtime_minutes,
                            prebuffer_mb=prebuffer_mb,
                            wave_timeout_sec=fail_fast_sec,
                            cancel_event=cancel_ev,
                            on_telemetry=_on_telem,
                            on_wave_telemetry=_on_wave_telem,
                            rank_offset=wave_start,
                        )
                        with self._lock:
                            self._active_hash = candidate_prepared.info_hash
                        win_sc = candidate_prepared.candidate or lead
                        self._update_state(
                            candidate={
                                "attempt": wave_start + 1,
                                "total_attempts": total_attempts,
                                "title": candidate_prepared.file_name,
                                "info_hash": candidate_prepared.info_hash,
                                "size_gb": round(candidate_prepared.file_size_bytes / (1024 ** 3), 2),
                                "seeders": win_sc.candidate.seeders,
                                "provider": win_sc.candidate.provider,
                                "score": win_sc.score,
                                "resolution": win_sc.tags.resolution,
                                "hdr": win_sc.tags.hdr_formats,
                                "audio_codec": win_sc.tags.audio_codec,
                                "needs_audio_remux": win_sc.tags.needs_audio_remux,
                            },
                            log_msg=f"נבחר המהיר ביותר: {candidate_prepared.file_name[:52]} ({candidate_prepared.telemetry.download_speed_mbps:.1f} Mbps)",
                        )

                        # 3. Fast ffprobe (10s hard timeout!) — if stream header/end-cues are unreachable
                        #    (e.g. 0-seeder incomplete swarm), reject & auto-fallback to next wave!
                        self._update_state(status="probing", log_msg="מזהה קודקים ופס-קול מקורי (ffprobe)...")
                        try:
                            media_info = probe_media(candidate_prepared.stream_url, timeout=10.0)
                            if media_info.duration_sec > 0:
                                duration_sec = media_info.duration_sec
                            decision = decide_playback(media_info)
                            if media_info.video:
                                video_desc = f"{media_info.video.codec_name.upper()} {media_info.video.width}x{media_info.video.height}"
                            self._update_state(
                                playback={
                                    "duration": format_dlna_time(duration_sec),
                                    "duration_sec": duration_sec,
                                    "audio_mode": decision.mode,
                                    "audio_reason": decision.reason,
                                    "video_info": video_desc,
                                },
                                log_msg=f"זיהוי: {video_desc} | מצב אודיו: {decision.mode}",
                            )
                            prepared = candidate_prepared
                            break
                        except Exception as probe_exc:
                            probe_err = f"ffprobe failed/timed out on {candidate_prepared.file_name[:40]}: {probe_exc}"
                            last_err = probe_err
                            self.history_store.record_torrent_outcome(
                                candidate_prepared.info_hash, "fail_fast", reason=probe_err
                            )
                            self.ts_client.remove_torrent(candidate_prepared.info_hash)
                            with self._lock:
                                self._active_hash = None
                            self._update_state(
                                log_msg=f"הקובץ תקוע/חסר חלקים (ffprobe נכשל תוך 10 שנ׳) — עובר לטורנט הבא..."
                            )
                            continue
                    except InterruptedError:
                        return
                    except FailFastError as exc:
                        last_err = exc.reason
                        for fh in (exc.failed_hashes or [sc.candidate.info_hash for sc in wave]):
                            self.history_store.record_torrent_outcome(fh, "fail_fast", reason=exc.reason)
                        self._update_state(log_msg=f"Fail-Fast (גל #{wave_no}): {exc.reason}")
                        if wave_start + wave_size < total_attempts:
                            self._update_state(log_msg="עובר לגל הטורנטים הבא...")
                        continue

            if cancel_ev.is_set():
                return

            if prepared is None:
                self._update_state(
                    status="error",
                    error=last_err or "כל הטורנטים נכשלו בבדיקת Fail-Fast",
                    log_msg="לא נמצא טורנט מהיר מספיק להזרמה",
                )
                self._cleanup_resources(stop_tv=False)
                return

            if cancel_ev.is_set():
                self._cleanup_resources(stop_tv=False)
                return

            # 4. Wake TV if asleep & Cast over DLNA
            self._update_state(
                status="casting",
                wave_telemetry=[],
                wave_info=None,
                log_msg="מתחבר ל-Samsung QE65Q80T...",
            )
            tv_ip = self.config.tv_ip
            if tv_ip:
                tv_awake = self._is_tv_awake(tv_ip)

                if not tv_awake and self.config.tv_mac:
                    self._update_state(log_msg="הטלוויזיה כבויה — שולח Wake-on-LAN...")
                    wake_on_lan(self.config.tv_mac, tv_ip=tv_ip)
                    deadline = time.time() + 18.0
                    while time.time() < deadline and not cancel_ev.is_set():
                        if self._is_tv_awake(tv_ip):
                            time.sleep(1.5)
                            break
                        time.sleep(1.0)

            control_url = f"http://{tv_ip}:9197/upnp/control/AVTransport1" if tv_ip else ""
            if not control_url:
                for dev in discover_ssdp():
                    found = fetch_control_url(dev.location)
                    if found:
                        control_url = found
                        break
            if not control_url:
                raise RuntimeError("לא נמצאה כתובת DLNA של הטלוויזיה.")

            use_remux = decision.mode == "audio_remux"

            # In Audio-Only Remux (MPEG-TS), Samsung Tizen resets external .srt clock to 0:00:00
            # on TimeSeekRange seeks. Starting MPEG-TS directly at `resume_from_sec` AND shifting
            # the .srt timestamps by `-resume_from_sec` keeps subtitles 100% synced!
            # When no subtitles are wanted (`srt_path is None`), serve a blank silent external SRT
            # so Samsung Tizen does NOT auto-enable embedded English MKV subtitles!
            base_start_sec = 0.0
            served_srt_path = srt_path
            if served_srt_path is None:
                with self._lock:
                    if self._sub_tmpdir is None:
                        self._sub_tmpdir = tempfile.TemporaryDirectory(prefix="smart_media_web_subs_")
                    blank_dir = Path(self._sub_tmpdir.name)
                served_srt_path = write_blank_subtitle(blank_dir / "blank_off.srt")
            if use_remux and resume_from_sec >= 10.0:
                base_start_sec = min(resume_from_sec, max(0.0, duration_sec - 15.0)) if duration_sec > 0 else resume_from_sec
                if (local_file_path is None) and prepared.file_size_bytes > 0 and duration_sec > 0:
                    self._update_state(
                        status="casting",
                        log_msg=f"⏩ מכין באפר וכתוביות מסונכרנות ל-{format_dlna_time(base_start_sec)}...",
                    )
                    est_byte = max(0, int((base_start_sec / duration_sec) * prepared.file_size_bytes) - 2 * 1024 * 1024)
                    try:
                        wreq = urllib.request.Request(
                            prepared.stream_url,
                            headers={"Range": f"bytes={est_byte}-{est_byte + 4 * 1024 * 1024}"},
                        )
                        with urllib.request.urlopen(wreq, timeout=15.0) as wresp:
                            wresp.read(2 * 1024 * 1024)
                        logger.info("[s=%s] Pre-warmed TorrServer resume offset %d bytes", session_id, est_byte)
                    except Exception as wexc:
                        logger.warning("[s=%s] Resume pre-warm warning: %s", session_id, wexc)
                if srt_path and srt_path.is_file():
                    shifted_file = srt_path.parent / f"{srt_path.stem}_at_{int(base_start_sec)}.srt"
                    served_srt_path = apply_subtitle_timing(srt_path, shifted_file, base_start_sec=base_start_sec, user_offset_sec=0.0)
                    logger.info("[s=%s] Shifted SRT by -%.1fs -> %s", session_id, base_start_sec, served_srt_path.name)

            if local_file_path is not None:
                server = MediaServer(
                    video_path=local_file_path,
                    subtitle_path=served_srt_path,
                    host=self.config.server_host,
                    port=self.config.server_port,
                    advertised_host=self.config.advertised_host,
                    timeseek_decision=decision if use_remux else None,
                    duration_sec=duration_sec,
                    base_start_sec=base_start_sec,
                )
            else:
                server = MediaServer(
                    upstream_video_url=prepared.stream_url,
                    upstream_video_name=prepared.file_name,
                    subtitle_path=served_srt_path,
                    host=self.config.server_host,
                    port=self.config.server_port,
                    advertised_host=self.config.advertised_host,
                    timeseek_decision=decision if use_remux else None,
                    duration_sec=duration_sec,
                    base_start_sec=base_start_sec,
                )
            server.start()
            client = DLNAClient(control_url)
            with self._lock:
                self._media_server = server
                self._dlna_client = client

            if use_remux:
                dlna_url = server.timeseek_url
                mime_type = "video/mp2t"
                dlna_flags = "DLNA.ORG_OP=10;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000"
            else:
                dlna_url = server.video_url
                mime_type = guess_mime_type(Path(prepared.file_name))
                dlna_flags = "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000"

            try:
                client.stop()
            except Exception:
                pass

            display_title = f"{title} ({year})".strip() if year else title
            eff_dur_sec = max(1.0, duration_sec - base_start_sec) if (use_remux and duration_sec > 0) else duration_sec
            win_cand = prepared.candidate.candidate if prepared.candidate else None
            with self._lock:
                self._active_cast_meta = {
                    "dlna_url": dlna_url,
                    "display_title": display_title,
                    "mime_type": mime_type,
                    "dlna_flags": dlna_flags,
                    "duration_sec": duration_sec,
                    "use_remux": use_remux,
                    "base_start_sec": base_start_sec,
                    "subtitle_offset_sec": 0.0,
                    "original_srt_path": srt_path,
                    "stream_url": prepared.stream_url,
                    "file_size_bytes": prepared.file_size_bytes,
                    "file_idx": win_cand.file_idx if win_cand else None,
                    "magnet": (win_cand.magnet if win_cand and win_cand.magnet else f"magnet:?xt=urn:btih:{prepared.info_hash}"),
                }
            client.set_av_transport_uri(
                uri=dlna_url,
                title=display_title,
                subtitle_url=server.subtitle_url,
                mime_type=mime_type,
                dlna_flags=dlna_flags,
                duration=format_dlna_time(eff_dur_sec) if eff_dur_sec > 0 else None,
            )
            time.sleep(1.0)
            client.play()
            self._update_state(
                status="playing",
                log_msg=(
                    f"הניגון התחיל בטלוויזיה מ-{format_dlna_time(base_start_sec)} (כתוביות מסונכרנות)!"
                    if base_start_sec >= 10.0
                    else "הניגון התחיל בטלוויזיה!"
                ),
            )

            # 5. Live Playback + P2P Telemetry Polling Loop
            play_confirmed = False
            play_confirmed_at: Optional[float] = None
            success_recorded = False
            # In audio_remux mode we already started directly at base_start_sec;
            # only Direct Play MKV needs post-PLAYING DLNA Seek for resume!
            resume_done = (resume_from_sec < 10.0) or (base_start_sec >= 10.0)
            last_saved_ts = time.monotonic()
            last_logged_transport = None
            last_good_rel_sec: float = max(0.0, float(resume_from_sec))
            local_recovery_count: int = 0
            last_recovery_ts: float = 0.0
            max_local_recoveries: int = 3
            while not cancel_ev.is_set():
                time.sleep(2.0)
                if cancel_ev.is_set():
                    break
                with self._lock:
                    if self._session_id != session_id:
                        return
                    cur_client = self._dlna_client
                    cur_hash = self._active_hash
                    cur_server = self._media_server

                if cur_client is None:
                    break

                # Poll DLNA playback state
                try:
                    tinfo = cur_client.get_transport_info()
                    pinfo = cur_client.get_position_info()
                    t_state = tinfo.get("CurrentTransportState", "")
                    t_status = tinfo.get("CurrentTransportStatus", "OK")
                    rel = pinfo.get("RelTime", "0:00:00")
                    dur = pinfo.get("TrackDuration", "") or format_dlna_time(duration_sec)
                    tv_rel_s = _safe_parse_time(rel)
                    with self._lock:
                        cur_base = float((self._active_cast_meta or {}).get("base_start_sec") or 0.0)
                    rel_s = cur_base + tv_rel_s
                    dur_s = duration_sec if duration_sec > 0 else _safe_parse_time(dur)
                    display_rel = format_dlna_time(rel_s)
                    display_dur = format_dlna_time(dur_s) if dur_s > 0 else (dur.split(".")[0] if "." in dur else dur)

                    if self._subtitle_switch_event.is_set():
                        # Pause STOPPED detection briefly while hot-swapping subtitle track
                        continue

                    if (t_state, t_status) != last_logged_transport:
                        last_logged_transport = (t_state, t_status)
                        logger.info(
                            "[s=%s] TV transport: state=%s status=%s rel=%s/%s",
                            session_id, t_state, t_status, rel, dur,
                        )

                    if t_state == "PLAYING":
                        if not play_confirmed:
                            play_confirmed = True
                            play_confirmed_at = time.monotonic()
                            # Immediately record working torrent & rewatch state WITHOUT ever clobbering
                            # an existing further in-progress resume point (unless user explicitly clicked Watch from Start)!
                            self._save_current_progress(
                                force=True,
                                min_pos_sec=max(resume_from_sec, 16.0),
                                preserve_further=not self._explicit_restart,
                            )
                        elif (
                            not success_recorded
                            and cur_hash
                            and t_status == "OK"
                            and (time.monotonic() - (play_confirmed_at or 0.0)) >= 60.0
                        ):
                            success_recorded = True
                            self.history_store.record_torrent_outcome(
                                cur_hash, "success", reason="Played smoothly >= 60s"
                            )
                            logger.info("[s=%s] Marked torrent %s as reliable (+score)", session_id, cur_hash[:12])
                        if not resume_done and resume_from_sec >= 10.0:
                            resume_done = True
                            target_sec = min(resume_from_sec, max(0.0, dur_s - 15.0)) if dur_s > 0 else resume_from_sec
                            target_str = format_dlna_time(target_sec)
                            self._seek_grace_until = time.monotonic() + 20.0
                            self._update_state(
                                status="seeking",
                                log_msg=f"⏩ מכין באפר וממשיך צפייה מ-{target_str}...",
                            )
                            # Pre-warm TorrServer pieces near the resume byte offset BEFORE TV seeks
                            # (skipped for local disk files which seek instantaneously!)
                            if (local_file_path is None) and prepared.file_size_bytes > 0 and dur_s > 0:
                                est_byte = max(0, int((target_sec / dur_s) * prepared.file_size_bytes) - 2 * 1024 * 1024)
                                try:
                                    warm_req = urllib.request.Request(
                                        prepared.stream_url,
                                        headers={"Range": f"bytes={est_byte}-{est_byte + 4 * 1024 * 1024}"},
                                    )
                                    with urllib.request.urlopen(warm_req, timeout=15.0) as wresp:
                                        wresp.read(2 * 1024 * 1024)
                                    logger.info("[s=%s] Pre-warmed TorrServer resume offset %d bytes", session_id, est_byte)
                                except Exception as wexc:
                                    logger.warning("[s=%s] Resume pre-warm warning: %s", session_id, wexc)
                            try:
                                cur_client.seek(target_str)
                                last_good_rel_sec = max(last_good_rel_sec, target_sec)
                                self._update_state(
                                    status="playing",
                                    playback={"rel_time": target_str, "rel_time_sec": target_sec},
                                    log_msg=f"המשך צפייה מ-{target_str} הופעל!",
                                )
                            except Exception as seek_exc:
                                self._update_state(log_msg=f"אזהרת קפיצה להמשך צפייה: {seek_exc}")

                    mapped_status = self._state.get("status", "playing")

                    if t_state == "PLAYING":
                        mapped_status = "playing"
                        if time.monotonic() < self._seek_grace_until and tv_rel_s > 0.5:
                            # Exit seek grace only once TV has settled near expected position (not stuck at 0:00:01)
                            if resume_done and (last_good_rel_sec < 30.0 or rel_s >= max(15.0, last_good_rel_sec - 30.0)):
                                self._seek_grace_until = 0.0
                    elif t_state == "PAUSED_PLAYBACK":
                        mapped_status = "paused"
                    elif t_state == "TRANSITIONING":
                        mapped_status = "seeking" if play_confirmed else "casting"
                    elif t_state == "STOPPED" and t_status == "OK" and time.monotonic() < self._seek_grace_until:
                        # Ignore transient STOPPED(OK) while TV finishes buffering a long Seek / subtitle reload
                        mapped_status = "seeking"
                    elif t_state == "STOPPED" and (play_confirmed or t_status != "OK"):
                        # CRITICAL: Always preserve the exact last known playback position (NEVER wipe to 0)!
                        best_pos = max(rel_s if rel_s >= 15.0 else 0.0, last_good_rel_sec)
                        if play_confirmed and best_pos >= 15.0:
                            self._save_current_progress(
                                force=True,
                                explicit_pos_sec=best_pos,
                                preserve_further=not self._can_rewind_saved_progress(best_pos),
                            )

                        # Auto-recover transient Samsung Tizen DLNA ERROR_OCCURRED on verified local disk files!
                        can_auto_recover = (
                            t_status != "OK"
                            and local_file_path is not None
                            and local_file_path.is_file()
                            and cur_server is not None
                            and play_confirmed
                            and local_recovery_count < max_local_recoveries
                            and (last_recovery_ts == 0.0 or (time.monotonic() - last_recovery_ts) >= 30.0)
                        )
                        if can_auto_recover:
                            local_recovery_count += 1
                            last_recovery_ts = time.monotonic()
                            recover_sec = max(0.0, best_pos - 3.0)
                            logger.warning(
                                "[s=%s] Local TV crash (%s at %s) — auto-recovering #%d/%d from %s",
                                session_id,
                                t_status,
                                format_dlna_time(best_pos),
                                local_recovery_count,
                                max_local_recoveries,
                                format_dlna_time(recover_sec),
                            )
                            recovered = self._recover_local_playback(
                                session_id=session_id,
                                cancel_ev=cancel_ev,
                                client=cur_client,
                                server=cur_server,
                                recover_sec=recover_sec,
                                attempt_no=local_recovery_count,
                                max_attempts=max_local_recoveries,
                                crash_status=t_status,
                                crash_pos=best_pos,
                            )
                            if recovered:
                                last_logged_transport = None
                                last_saved_ts = time.monotonic()
                                continue
                            if cancel_ev.is_set():
                                return

                        telem_now = self._state.get("telemetry") or {}
                        if cur_hash and t_status != "OK":
                            self.history_store.record_torrent_outcome(
                                cur_hash,
                                "crash",
                                reason=f"TV {t_status} at {rel}",
                            )
                            logger.warning(
                                "[s=%s] Penalized torrent %s for TV crash (%s at %s)",
                                session_id, cur_hash[:12], t_status, rel,
                            )
                        logger.warning(
                            "[s=%s] TV STOPPED (status=%s) at rel=%s/%s (saved=%s) | speed=%.1fMbps peers=%s buf=%sMB",
                            session_id,
                            t_status,
                            rel,
                            dur,
                            format_dlna_time(best_pos),
                            float(telem_now.get("download_speed_mbps") or 0.0),
                            telem_now.get("active_peers"),
                            round((telem_now.get("preloaded_bytes") or 0) / (1024 * 1024), 1),
                        )
                        if t_status != "OK":
                            if local_file_path is not None:
                                err_msg = (
                                    f"הטלוויזיה הפסיקה את הניגון מהכונן ({t_status}) ב-{format_dlna_time(best_pos)} — "
                                    "נקודת ההמשך נשמרה, לחץ 'המשך מהנקודה' להמשך מיידי."
                                )
                            else:
                                err_msg = (
                                    f"הטלוויזיה דיווחה על שגיאת ניגון ({t_status}) — "
                                    "נקודת ההמשך נשמרה והטורנט סומן כבעייתי, נסה לנגן שוב."
                                )
                        else:
                            err_msg = ""
                        self._update_state(
                            status="error" if t_status != "OK" else "stopped",
                            error=err_msg,
                            playback={
                                "transport_state": "STOPPED",
                                "transport_status": t_status,
                                "rel_time": format_dlna_time(best_pos) if best_pos >= 15.0 else display_rel,
                                "rel_time_sec": best_pos if best_pos >= 15.0 else rel_s,
                            },
                            log_msg=(
                                f"שגיאת ניגון בטלוויזיה ({t_status}, {format_dlna_time(best_pos)}) — המיקום נשמר בבטחה ונוקה RAM."
                                if t_status != "OK"
                                else f"הניגון הופסק מהטלוויזיה ({t_status}, {format_dlna_time(best_pos)}) — נשמר מיקום ונוקה RAM."
                            ),
                        )
                        self._cleanup_resources(stop_tv=False)
                        return

                    if (
                        t_state in ("PLAYING", "PAUSED_PLAYBACK")
                        and t_status == "OK"
                        and resume_done
                        and time.monotonic() >= self._seek_grace_until
                        and rel_s >= 15.0
                    ):
                        last_good_rel_sec = rel_s

                    # Also refresh live TorrServer speed/peers while watching
                    telem_update = None
                    if cur_hash:
                        try:
                            ti = self.ts_client.get_torrent(cur_hash)
                            req_bps = (prepared.file_size_bytes / max(dur_s, 1.0)) if prepared.file_size_bytes > 0 else 0.0
                            snap = TelemetrySnapshot(
                                info_hash=cur_hash,
                                title=prepared.file_name,
                                stat=int(ti.get("stat") or 0),
                                stat_string=str(ti.get("stat_string") or ""),
                                active_peers=int(ti.get("active_peers") or 0),
                                connected_seeders=int(ti.get("connected_seeders") or 0),
                                total_peers=int(ti.get("total_peers") or 0),
                                download_speed_bps=float(ti.get("download_speed") or 0.0),
                                required_bitrate_bps=req_bps,
                                preloaded_bytes=max(int(ti.get("preloaded_bytes") or 0), int(ti.get("loaded_size") or 0)),
                                target_prebuffer_bytes=int(prebuffer_mb * 1024 * 1024),
                                file_size_bytes=prepared.file_size_bytes,
                                phase="streaming",
                                message="Streaming to TV",
                            )
                            telem_update = snap.to_dict()
                        except Exception:
                            pass

                    updates: Dict[str, Any] = {
                        "status": mapped_status,
                        "playback": {
                            "transport_state": t_state,
                            "transport_status": t_status,
                            "rel_time": display_rel,
                            "rel_time_sec": rel_s,
                            "duration": display_dur,
                            "duration_sec": dur_s,
                        },
                    }
                    if telem_update is not None:
                        updates["telemetry"] = telem_update
                    self._update_state(**updates)
                    if (
                        play_confirmed
                        and resume_done
                        and time.monotonic() >= self._seek_grace_until
                        and t_state in ("PLAYING", "PAUSED_PLAYBACK")
                        and t_status == "OK"
                        and rel_s >= 15.0
                        and (time.monotonic() - last_saved_ts) >= 10.0
                    ):
                        self._save_current_progress(
                            force=False,
                            explicit_pos_sec=rel_s,
                            preserve_further=not self._can_rewind_saved_progress(rel_s),
                        )
                        last_saved_ts = time.monotonic()
                except Exception:
                    pass
        except Exception as exc:
            if not cancel_ev.is_set():
                self._update_state(
                    status="error",
                    error=str(exc),
                    log_msg=f"שגיאה: {exc}",
                )
            self._cleanup_resources(stop_tv=False)

    def _recover_local_playback(
        self,
        session_id: int,
        cancel_ev: threading.Event,
        client: DLNAClient,
        server: MediaServer,
        recover_sec: float,
        attempt_no: int,
        max_attempts: int,
        crash_status: str,
        crash_pos: float,
    ) -> bool:
        """Seamlessly restart local-disk DLNA playback on Samsung Q80T after a transient ERROR_OCCURRED."""
        with self._lock:
            cast_meta = dict(self._active_cast_meta or {})
            sub_tmpdir = self._sub_tmpdir
            self._sub_version += 1
            ver = self._sub_version

        if not cast_meta or cancel_ev.is_set():
            return False

        recover_str = format_dlna_time(recover_sec)
        self._update_state(
            status="recovering",
            log_msg=(
                f"⚡ זוהתה הפסקה פתאומית בטלוויזיה ב-{format_dlna_time(crash_pos)} ({crash_status}) — "
                f"משחזר ניגון אוטומטית מהכונן אל {recover_str} (ניסיון {attempt_no}/{max_attempts})..."
            ),
        )
        self._seek_grace_until = time.monotonic() + 30.0
        try:
            dur_sec = float(cast_meta.get("duration_sec") or 0.0)
            use_remux = bool(cast_meta.get("use_remux"))
            orig_srt = cast_meta.get("original_srt_path")
            sub_offset = float(cast_meta.get("subtitle_offset_sec") or 0.0)

            try:
                client.stop()
            except Exception:
                pass
            time.sleep(0.8)
            if cancel_ev.is_set():
                return False

            if use_remux and recover_sec >= 10.0:
                if orig_srt and Path(orig_srt).is_file():
                    out_dir = Path(sub_tmpdir.name) if sub_tmpdir else Path(orig_srt).parent
                    shifted = apply_subtitle_timing(
                        Path(orig_srt),
                        out_dir / f"{Path(orig_srt).stem}_rec{ver}_{int(recover_sec)}.srt",
                        base_start_sec=recover_sec,
                        user_offset_sec=sub_offset,
                    )
                    server.set_subtitle_path(shifted)
                server.set_base_start_sec(recover_sec)
                with self._lock:
                    if self._active_cast_meta is not None:
                        self._active_cast_meta["base_start_sec"] = recover_sec
                eff_dur = max(1.0, dur_sec - recover_sec) if dur_sec > 0 else 0.0
            else:
                eff_dur = dur_sec

            client.set_av_transport_uri(
                uri=cast_meta["dlna_url"],
                title=cast_meta["display_title"],
                subtitle_url=server.subtitle_url,
                mime_type=cast_meta["mime_type"],
                dlna_flags=cast_meta["dlna_flags"],
                duration=format_dlna_time(eff_dur) if eff_dur > 0 else None,
            )
            time.sleep(0.9)
            if cancel_ev.is_set():
                return False
            client.play()

            if (not use_remux) and recover_sec >= 10.0:
                wait_dl = time.monotonic() + 12.0
                while time.monotonic() < wait_dl and not cancel_ev.is_set():
                    try:
                        ti = client.get_transport_info()
                        if ti.get("CurrentTransportState") == "PLAYING":
                            break
                    except Exception:
                        pass
                    time.sleep(0.4)
                if cancel_ev.is_set():
                    return False
                client.seek(recover_str)

            self._seek_grace_until = time.monotonic() + 25.0
            self._update_state(
                status="playing",
                playback={
                    "transport_state": "PLAYING",
                    "transport_status": "OK",
                    "rel_time": recover_str,
                    "rel_time_sec": recover_sec,
                },
                log_msg=f"✅ הניגון מהכונן שוחזר אוטומטית ב-{recover_str}!",
            )
            return True
        except Exception as rec_exc:
            logger.warning("[s=%s] Auto-recovery #%d failed: %s", session_id, attempt_no, rec_exc)
            return False

    # --- Remote Controls ---

    @staticmethod
    def _is_tv_awake(tv_ip: str) -> bool:
        """Reliable TV wake check: tests DLNA port 9197 first (fast, stays up even when port 8001 is busy),
        then falls back to Samsung REST API port 8001 with generous timeout to avoid false Wake-on-LAN."""
        if not tv_ip:
            return False
        try:
            with socket.create_connection((tv_ip, 9197), timeout=1.5):
                return True
        except OSError:
            pass
        for attempt_timeout in (2.5, 3.0):
            try:
                get_tv_info(tv_ip, timeout=attempt_timeout)
                return True
            except Exception:
                time.sleep(0.3)
        return False

    def _require_dlna(self) -> DLNAClient:
        with self._lock:
            if self._dlna_client is not None:
                return self._dlna_client
        if self.config.tv_ip:
            return DLNAClient(f"http://{self.config.tv_ip}:9197/upnp/control/AVTransport1")
        raise RuntimeError("אין חיבור DLNA פעיל לטלוויזיה.")

    def remote_play(self) -> Dict[str, Any]:
        client = self._require_dlna()
        client.play()
        self._update_state(status="playing", playback={"transport_state": "PLAYING"}, log_msg="▶ המשך ניגון")
        return self.get_state()

    def remote_pause(self) -> Dict[str, Any]:
        client = self._require_dlna()
        client.pause()
        with self._lock:
            cur_sec = float(self._state["playback"].get("rel_time_sec") or 0.0)
        self._save_current_progress(force=False, preserve_further=not self._can_rewind_saved_progress(cur_sec))
        self._update_state(status="paused", playback={"transport_state": "PAUSED_PLAYBACK"}, log_msg="⏸ השהיה")
        return self.get_state()

    def remote_seek(self, seconds: Optional[float] = None, delta: Optional[float] = None) -> Dict[str, Any]:
        client = self._require_dlna()
        with self._lock:
            cur_sec = float(self._state["playback"].get("rel_time_sec") or 0.0)
            dur_sec = float(self._state["playback"].get("duration_sec") or 0.0)

        if seconds is not None:
            target_sec = max(0.0, float(seconds))
        elif delta is not None:
            target_sec = max(0.0, cur_sec + float(delta))
        else:
            raise ValueError("Must specify 'seconds' or 'delta'.")

        if dur_sec > 0:
            target_sec = min(target_sec, max(0.0, dur_sec - 5.0))

        target_str = format_dlna_time(target_sec)
        with self._lock:
            cast_meta = dict(self._active_cast_meta or {})
            server = self._media_server
            sub_tmpdir = self._sub_tmpdir

        # In Audio-Only Remux (with or without subtitles), re-anchor base_start_sec cleanly
        # so long seeks jump reliably without Tizen TimeSeekRange timeouts & keep subtitles 100% synced!
        orig_srt = cast_meta.get("original_srt_path")
        if cast_meta.get("use_remux") and server is not None:
            self._update_state(status="seeking", log_msg=f"⏩ קופץ אל {target_str} (עם סנכרון כתוביות ובאפר)...")
            self._subtitle_switch_event.set()
            self._seek_grace_until = time.monotonic() + 28.0
            try:
                dur_sec = float(cast_meta.get("duration_sec") or 0.0)
                fsize = int(cast_meta.get("file_size_bytes") or 0)
                stream_url = str(cast_meta.get("stream_url") or "")
                if fsize > 0 and dur_sec > 0 and stream_url.startswith("http") and target_sec >= 5.0:
                    est_byte = max(0, int((target_sec / dur_sec) * fsize) - 2 * 1024 * 1024)
                    try:
                        wreq = urllib.request.Request(
                            stream_url,
                            headers={"Range": f"bytes={est_byte}-{est_byte + 6 * 1024 * 1024}"},
                        )
                        with urllib.request.urlopen(wreq, timeout=18.0) as wresp:
                            wresp.read(3 * 1024 * 1024)
                        logger.info("Pre-warmed TorrServer long-seek offset %d bytes (target=%s)", est_byte, target_str)
                    except Exception as wexc:
                        logger.warning("Long-seek pre-warm warning: %s", wexc)

                with self._lock:
                    self._sub_version += 1
                    ver = self._sub_version
                    if self._active_cast_meta is not None:
                        self._active_cast_meta["base_start_sec"] = target_sec
                if orig_srt and Path(orig_srt).is_file():
                    out_dir = Path(sub_tmpdir.name) if sub_tmpdir else Path(orig_srt).parent
                    sub_offset = float(cast_meta.get("subtitle_offset_sec") or 0.0)
                    shifted = apply_subtitle_timing(
                        Path(orig_srt),
                        out_dir / f"{Path(orig_srt).stem}_seek{ver}_{int(target_sec)}.srt",
                        base_start_sec=target_sec,
                        user_offset_sec=sub_offset,
                    )
                    server.set_subtitle_path(shifted)
                server.set_base_start_sec(target_sec)
                eff_dur = max(1.0, dur_sec - target_sec) if dur_sec > 0 else 0.0
                try:
                    client.stop()
                except Exception:
                    pass
                time.sleep(0.5)
                client.set_av_transport_uri(
                    uri=cast_meta["dlna_url"],
                    title=cast_meta["display_title"],
                    subtitle_url=server.subtitle_url,
                    mime_type=cast_meta["mime_type"],
                    dlna_flags=cast_meta["dlna_flags"],
                    duration=format_dlna_time(eff_dur) if eff_dur > 0 else None,
                )
                time.sleep(0.9)
                client.play()
                self._seek_grace_until = time.monotonic() + 25.0
            finally:
                self._subtitle_switch_event.clear()
        else:
            self._update_state(status="seeking", log_msg=f"⏩ קופץ אל {target_str}...")
            self._seek_grace_until = time.monotonic() + 20.0
            client.seek(target_str)

        with self._lock:
            self._manual_seek_happened = True
            if target_sec < 1.0:
                self._explicit_restart = True
        self._update_state(
            status="playing",
            playback={"rel_time": target_str, "rel_time_sec": target_sec},
            log_msg="↺ קפיצה להתחלה (0:00:00) הושלמה" if target_sec < 1.0 else f"קפיצה ל-{target_str} הושלמה",
        )
        if target_sec >= 15.0:
            self._save_current_progress(force=False, explicit_pos_sec=target_sec, preserve_further=False)
        elif target_sec < 1.0:
            self._save_current_progress(force=True, explicit_pos_sec=0.0, preserve_further=False)
        return self.get_state()

    def _reload_tv_with_subtitle(
        self,
        new_srt: Optional[Path],
        user_offset_sec: float,
        sub_info: Optional[Dict[str, Any]],
        log_msg: str,
    ) -> Dict[str, Any]:
        """Internal helper: hot-reload Samsung TV with an updated/offset/blank SRT at the exact live second."""
        with self._lock:
            server = self._media_server
            client = self._dlna_client
            cast_meta = dict(self._active_cast_meta or {})
            st = dict(self._state)
            sub_tmpdir = self._sub_tmpdir
            if sub_tmpdir is None:
                sub_tmpdir = tempfile.TemporaryDirectory(prefix="smart_media_web_subs_")
                self._sub_tmpdir = sub_tmpdir
            self._sub_version += 1
            ver = self._sub_version

        if server is None or client is None or not cast_meta:
            raise RuntimeError("אין ניגון פעיל כרגע שאפשר להחליף לו כתוביות.")

        # Read live position RIGHT BEFORE stopping TV (after any download is already done!) to avoid jump
        cur_pos = float((st.get("playback") or {}).get("rel_time_sec") or 0.0)
        cur_base = float(cast_meta.get("base_start_sec") or 0.0)
        try:
            pinfo = client.get_position_info()
            live_pos = _safe_parse_time(pinfo.get("RelTime", ""))
            if live_pos > 0:
                cur_pos = cur_base + live_pos
        except Exception:
            pass

        self._subtitle_switch_event.set()
        self._seek_grace_until = time.monotonic() + 25.0
        try:
            dur_sec = float(cast_meta.get("duration_sec") or 0.0)
            use_remux = bool(cast_meta.get("use_remux"))
            out_dir = Path(sub_tmpdir.name)

            with self._lock:
                if self._active_cast_meta is not None:
                    self._active_cast_meta["original_srt_path"] = new_srt
                    self._active_cast_meta["subtitle_offset_sec"] = round(float(user_offset_sec), 2)

            if new_srt is None or not new_srt.is_file():
                # Serve a blank silent external SRT so Samsung Tizen does NOT fall back to embedded English MKV subs!
                served_srt = write_blank_subtitle(out_dir / f"blank_off_v{ver}.srt")
                if use_remux and cur_pos >= 10.0:
                    server.set_base_start_sec(cur_pos)
                    with self._lock:
                        if self._active_cast_meta is not None:
                            self._active_cast_meta["base_start_sec"] = cur_pos
                    eff_dur = max(1.0, dur_sec - cur_pos) if dur_sec > 0 else 0.0
                else:
                    eff_dur = dur_sec
            elif use_remux and cur_pos >= 10.0:
                served_srt = apply_subtitle_timing(
                    new_srt,
                    out_dir / f"{new_srt.stem}_v{ver}_at_{int(cur_pos)}.srt",
                    base_start_sec=cur_pos,
                    user_offset_sec=user_offset_sec,
                )
                fsize = int(cast_meta.get("file_size_bytes") or 0)
                stream_url = str(cast_meta.get("stream_url") or "")
                if fsize > 0 and dur_sec > 0 and stream_url.startswith("http"):
                    est_byte = max(0, int((cur_pos / dur_sec) * fsize) - 2 * 1024 * 1024)
                    try:
                        wreq = urllib.request.Request(
                            stream_url,
                            headers={"Range": f"bytes={est_byte}-{est_byte + 3 * 1024 * 1024}"},
                        )
                        with urllib.request.urlopen(wreq, timeout=10.0) as wresp:
                            wresp.read(1024 * 1024)
                    except Exception:
                        pass
                server.set_base_start_sec(cur_pos)
                with self._lock:
                    if self._active_cast_meta is not None:
                        self._active_cast_meta["base_start_sec"] = cur_pos
                eff_dur = max(1.0, dur_sec - cur_pos) if dur_sec > 0 else 0.0
            else:
                served_srt = apply_subtitle_timing(
                    new_srt,
                    out_dir / f"{new_srt.stem}_v{ver}_off.srt",
                    base_start_sec=0.0,
                    user_offset_sec=user_offset_sec,
                )
                eff_dur = dur_sec

            server.set_subtitle_path(served_srt)
            try:
                client.stop()
            except Exception:
                pass
            time.sleep(0.35)
            client.set_av_transport_uri(
                uri=cast_meta["dlna_url"],
                title=cast_meta["display_title"],
                subtitle_url=server.subtitle_url,
                mime_type=cast_meta["mime_type"],
                dlna_flags=cast_meta["dlna_flags"],
                duration=format_dlna_time(eff_dur) if eff_dur > 0 else None,
            )
            time.sleep(0.75)
            client.play()

            # For Direct Play MKV only: seek back to exact cur_pos
            if (not use_remux) and cur_pos >= 10.0:
                wait_dl = time.time() + 10.0
                while time.time() < wait_dl:
                    try:
                        ti = client.get_transport_info()
                        if ti.get("CurrentTransportState") == "PLAYING":
                            break
                    except Exception:
                        pass
                    time.sleep(0.35)

                target_str = format_dlna_time(cur_pos)
                try:
                    client.seek(target_str)
                except Exception as exc:
                    logger.warning("Subtitle-switch resume seek warning: %s", exc)

            self._update_state(
                status="playing",
                subtitle=sub_info,
                log_msg=log_msg.replace("{POS}", format_dlna_time(cur_pos)),
            )
        finally:
            self._subtitle_switch_event.clear()

        return self.get_state()

    def switch_subtitle(
        self,
        subtitle_mode: str = "custom",  # "custom" | "auto" | "none"
        subtitle_url: str = "",
        subtitle_name: str = "",
        subtitle_lang: str = "heb",
    ) -> Dict[str, Any]:
        """Hot-swap or disable external Hebrew/English .srt subtitles while playing!

        Downloads the selected .srt FIRST while playback continues uninterrupted, then
        captures the exact live timestamp and reloads with a cache-busted URL (or blank
        silent SRT when Off so Samsung never falls back to embedded MKV English subs).
        """
        with self._lock:
            if self._media_server is None or self._dlna_client is None or not self._active_cast_meta:
                raise RuntimeError("אין ניגון פעיל כרגע שאפשר להחליף לו כתוביות.")
            st = dict(self._state)
            sub_tmpdir = self._sub_tmpdir
            if sub_tmpdir is None:
                sub_tmpdir = tempfile.TemporaryDirectory(prefix="smart_media_web_subs_")
                self._sub_tmpdir = sub_tmpdir
            self._sub_version += 1
            ver = self._sub_version

        imdb_id = str(st.get("imdb_id") or "movie")
        media_type = str(st.get("media_type") or "movie")
        season = st.get("season")
        episode = st.get("episode")

        new_srt: Optional[Path] = None
        if subtitle_mode == "none":
            self._update_state(log_msg="💬 מכבה כתוביות (Off)...")
            sub_info = {"name": "כבוי (Off)", "lang": "none", "url": "", "offset_sec": 0.0, "is_off": True}
            return self._reload_tv_with_subtitle(
                new_srt=None,
                user_offset_sec=0.0,
                sub_info=sub_info,
                log_msg="💬 הכתוביות כובו (Off) — חזרה ל-{POS}",
            )

        if subtitle_mode == "custom" and subtitle_url:
            self._update_state(log_msg=f"💬 מוריד כתוביות: {subtitle_name or subtitle_lang}...")
            cand = SubtitleCandidate(
                sub_id=f"live_{ver}",
                lang=subtitle_lang,
                url=subtitle_url,
                release_name=subtitle_name or subtitle_lang,
            )
            new_srt = download_subtitle(
                cand,
                Path(sub_tmpdir.name),
                filename_stem=f"{imdb_id}_v{ver}_{subtitle_lang}",
            )
        else:
            self._update_state(log_msg="💬 מחפש כתוביות עברית אוטומטיות...")
            new_srt = fetch_and_download_hebrew_subtitle(
                imdb_id=imdb_id,
                dest_dir=Path(sub_tmpdir.name),
                media_type=media_type,
                season=season,
                episode=episode,
                filename_stem=f"{imdb_id}_v{ver}",
                api_key=self.config.opensubtitles_api_key or None,
            )
            if new_srt is None:
                raise RuntimeError("לא נמצאו כתוביות עברית זמינות.")

        sub_info = {
            "name": subtitle_name or new_srt.name,
            "lang": subtitle_lang,
            "url": subtitle_url or "",
            "offset_sec": 0.0,
            "is_off": False,
            "size_bytes": new_srt.stat().st_size,
        }
        return self._reload_tv_with_subtitle(
            new_srt=new_srt,
            user_offset_sec=0.0,
            sub_info=sub_info,
            log_msg=f"💬 כתוביות הוחלפו ({sub_info['name']}) — חזרה ל-{{POS}}",
        )

    def adjust_subtitle_offset(
        self,
        delta_sec: Optional[float] = None,
        offset_sec: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Shift active subtitles forward (+sec = later) or backward (-sec = earlier) live."""
        with self._lock:
            cast_meta = dict(self._active_cast_meta or {})
            st = dict(self._state)

        orig_srt = cast_meta.get("original_srt_path")
        if not orig_srt or not Path(orig_srt).is_file():
            raise RuntimeError("אין כתוביות פעילות כרגע ליישור סנכרון.")

        cur_offset = float(cast_meta.get("subtitle_offset_sec") or 0.0)
        if offset_sec is not None:
            new_offset = float(offset_sec)
        elif delta_sec is not None:
            new_offset = cur_offset + float(delta_sec)
        else:
            raise ValueError("Specify 'offset_sec' or 'delta_sec'.")

        new_offset = round(max(-60.0, min(60.0, new_offset)), 2)
        cur_sub = dict(st.get("subtitle") or {})
        cur_sub["offset_sec"] = new_offset
        cur_sub["is_off"] = False
        sign = "+" if new_offset > 0 else ""
        return self._reload_tv_with_subtitle(
            new_srt=Path(orig_srt),
            user_offset_sec=new_offset,
            sub_info=cur_sub,
            log_msg=f"⏱️ סנכרון כתוביות עודכן ל-{sign}{new_offset:.1f}s — חזרה ל-{{POS}}",
        )

    def auto_sync_subtitles(self) -> Dict[str, Any]:
        """Analyze live audio speech vs SRT cues via FFmpeg and automatically align subtitle offset."""
        with self._lock:
            cast_meta = dict(self._active_cast_meta or {})
            st = dict(self._state)

        orig_srt = cast_meta.get("original_srt_path")
        stream_url = str(cast_meta.get("stream_url") or "")
        if not orig_srt or not Path(orig_srt).is_file() or not stream_url:
            raise RuntimeError("אין כתוביות או זרם פעיל לסנכרון אוטומטי.")

        cur_pos = float((st.get("playback") or {}).get("rel_time_sec") or 60.0)
        win_start = max(15.0, cur_pos - 20.0) if cur_pos >= 35.0 else 45.0
        self._update_state(log_msg="✨ מנתח פס-קול ומסנכרן כתוביות אוטומטית לשמע (FFmpeg)...")

        analysis = estimate_audio_subtitle_offset(
            stream_url=stream_url,
            srt_path=Path(orig_srt),
            window_start_sec=win_start,
            window_duration_sec=90.0,
            max_shift_sec=15.0,
        )
        detected = float(analysis.get("offset_sec") or 0.0)
        confidence = float(analysis.get("confidence") or 0.0)

        if confidence < 0.15:
            msg = f"לא נמצאה התאמת דיבור ברורה מספיק (confidence={confidence:.2f}) — אפשר להזיז ידנית עם +/-"
            self._update_state(log_msg=f"✨ {msg}")
            return {"applied": False, "message": msg, **analysis, "state": self.get_state()}

        state = self.adjust_subtitle_offset(offset_sec=detected)
        sign = "+" if detected > 0 else ""
        return {
            "applied": True,
            "message": f"סונכרן אוטומטית ל-{sign}{detected:.1f}s (רמת ביטחון {int(confidence * 100)}%)",
            **analysis,
            "state": state,
        }

    def stop(self, notify_idle: bool = True) -> Dict[str, Any]:
        with self._lock:
            cur_sec = float(self._state["playback"].get("rel_time_sec") or 0.0)
        self._save_current_progress(force=False, preserve_further=not self._can_rewind_saved_progress(cur_sec))
        with self._lock:
            self._cancel_event.set()
        self._cleanup_resources(stop_tv=True)
        if notify_idle:
            with self._lock:
                self._state = self._idle_state()
                self._state["logs"] = [{"ts": time.strftime("%H:%M:%S"), "msg": "⏹ הניגון נעצר וזיכרון ה-RAM נוקה"}]
            self._broadcast()
        return self.get_state()
