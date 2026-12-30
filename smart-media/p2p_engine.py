"""P2P Sequential Streaming Engine via TorrServer (RAM-only ring buffer).

Provides:
- TorrServer REST API control (add, stat, preload, stream URL, drop, remove)
- Real-time telemetry snapshots (peers, seeders, download speed vs required bitrate, pre-buffer %)
- Pre-buffer gate before sending DLNA Play to the TV
- Fail-Fast engine that aborts dead or too-slow torrents within 10-15s and falls back
  automatically to the next ranked torrent candidate
"""

from __future__ import annotations

import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Callable, List, Optional, Tuple

from quality_scorer import ScoredCandidate, TorrentCandidate


VIDEO_EXTENSIONS = frozenset({".mkv", ".mp4", ".m4v", ".avi", ".ts", ".m2ts", ".mov", ".webm"})


@dataclass
class TelemetrySnapshot:
    info_hash: str
    title: str
    stat: int = 0
    stat_string: str = ""
    active_peers: int = 0
    connected_seeders: int = 0
    total_peers: int = 0
    download_speed_bps: float = 0.0  # bytes per second
    required_bitrate_bps: float = 0.0  # bytes per second
    preloaded_bytes: int = 0
    target_prebuffer_bytes: int = 30 * 1024 * 1024
    file_size_bytes: int = 0
    elapsed_sec: float = 0.0
    phase: str = "init"
    message: str = ""

    @property
    def download_speed_mbps(self) -> float:
        return (self.download_speed_bps * 8.0) / 1_000_000.0

    @property
    def download_speed_mbs(self) -> float:
        return self.download_speed_bps / (1024.0 * 1024.0)

    @property
    def required_bitrate_mbps(self) -> float:
        return (self.required_bitrate_bps * 8.0) / 1_000_000.0

    @property
    def prebuffer_pct(self) -> float:
        if self.target_prebuffer_bytes <= 0:
            return 100.0
        return min(100.0, (self.preloaded_bytes / self.target_prebuffer_bytes) * 100.0)

    def to_dict(self) -> dict:
        d = asdict(self)
        d["download_speed_mbps"] = round(self.download_speed_mbps, 2)
        d["download_speed_mbs"] = round(self.download_speed_mbs, 2)
        d["required_bitrate_mbps"] = round(self.required_bitrate_mbps, 2)
        d["prebuffer_pct"] = round(self.prebuffer_pct, 1)
        return d


class FailFastError(RuntimeError):
    """Raised when a torrent fails peer/speed/buffer health checks within the Fail-Fast window."""

    def __init__(
        self,
        reason: str,
        telemetry: Optional[TelemetrySnapshot] = None,
        failed_hashes: Optional[List[str]] = None,
    ) -> None:
        super().__init__(reason)
        self.reason = reason
        self.telemetry = telemetry
        self.failed_hashes = list(failed_hashes or [])


@dataclass
class PreparedStream:
    info_hash: str
    file_id: int
    file_name: str
    file_size_bytes: int
    stream_url: str
    telemetry: TelemetrySnapshot
    candidate: Optional[ScoredCandidate] = None


def select_video_file(
    file_stats: List[dict],
    preferred_file_idx: Optional[int] = None,
    preferred_filename: str = "",
) -> Optional[Tuple[int, str, int]]:
    """Select the target video file from TorrServer's `file_stats` list.

    Returns (torrserver_file_id, basename, length_bytes) or None if empty.
    """
    if not file_stats:
        return None

    normalized = []
    for item in file_stats:
        fid = int(item.get("id", 1))
        path_str = str(item.get("path") or f"file_{fid}")
        name = Path(path_str).name
        ext = Path(name).suffix.lower()
        length = int(item.get("length") or 0)
        is_video = ext in VIDEO_EXTENSIONS
        is_sample = "sample" in name.lower() and length < 150 * 1024 * 1024
        normalized.append((fid, name, length, is_video, is_sample))

    # 1. Exact filename match from Torrentio behaviorHints
    if preferred_filename:
        pref_name = Path(preferred_filename).name.lower()
        for fid, name, length, is_video, _ in normalized:
            if name.lower() == pref_name:
                return fid, name, length

    # 2. Match Torrentio 0-based fileIdx -> TorrServer 1-based id
    if preferred_file_idx is not None:
        target_id = preferred_file_idx + 1
        for fid, name, length, is_video, _ in normalized:
            if fid == target_id and is_video:
                return fid, name, length

    # 3. Largest non-sample video file
    videos = [row for row in normalized if row[3] and not row[4]]
    if videos:
        videos.sort(key=lambda r: r[2], reverse=True)
        fid, name, length, _, _ = videos[0]
        return fid, name, length

    # 4. Any video file or largest file overall
    any_videos = [row for row in normalized if row[3]]
    pool = any_videos or normalized
    pool.sort(key=lambda r: r[2], reverse=True)
    fid, name, length, _, _ = pool[0]
    return fid, name, length


def evaluate_fail_fast(
    elapsed_sec: float,
    telemetry: TelemetrySnapshot,
    fail_fast_timeout_sec: float = 16.0,
    metadata_timeout_sec: float = 10.0,
) -> Optional[str]:
    """Evaluate whether the active torrent should be cut immediately (Fail-Fast).

    Cuts truly dead/zero-peer torrents quickly (~10s), while giving actively
    warming P2P swarms enough time to finish handshakes and fill the buffer.
    """
    # 1. Never resolved metadata (dead magnet / zero DHT & tracker peers)
    if telemetry.file_size_bytes <= 0 and elapsed_sec >= metadata_timeout_sec:
        return (
            f"Fail-Fast: No metadata or peers found after {elapsed_sec:.1f}s "
            f"(peers={telemetry.total_peers})"
        )

    # 2. Metadata exists, but zero peers & zero bytes after 10s
    zero_peer_limit = min(10.0, fail_fast_timeout_sec)
    if (
        elapsed_sec >= zero_peer_limit
        and telemetry.active_peers == 0
        and telemetry.preloaded_bytes == 0
    ):
        return (
            f"Fail-Fast: 0 active peers and 0 bytes buffered after {elapsed_sec:.1f}s"
        )

    # 3. Full Fail-Fast window check: speed vs required bitrate & stall check
    if elapsed_sec >= fail_fast_timeout_sec:
        if telemetry.preloaded_bytes == 0:
            return (
                f"Fail-Fast: 0 bytes downloaded after {elapsed_sec:.1f}s "
                f"(active_peers={telemetry.active_peers})"
            )

        # If buffer already filled, never fail-fast
        if telemetry.preloaded_bytes >= telemetry.target_prebuffer_bytes:
            return None

        avg_bps = telemetry.preloaded_bytes / max(elapsed_sec, 1.0)
        effective_bps = max(telemetry.download_speed_bps, avg_bps)
        effective_mbps = (effective_bps * 8.0) / 1_000_000.0

        # Grace window: if torrent already buffered >=50% and still has active peers,
        # give it extra time (+6s) before cutting so warming swarms aren't killed prematurely
        grace_limit = fail_fast_timeout_sec + 6.0
        if telemetry.prebuffer_pct >= 50.0 and telemetry.active_peers >= 1 and elapsed_sec < grace_limit:
            return None

        if (
            telemetry.required_bitrate_bps > 0
            and effective_bps < telemetry.required_bitrate_bps * 0.55
        ):
            req_mbps = telemetry.required_bitrate_mbps
            return (
                f"Fail-Fast: Download speed {effective_mbps:.1f} Mbps is below required "
                f"{req_mbps:.1f} Mbps after {elapsed_sec:.1f}s (peers={telemetry.active_peers})"
            )

        if telemetry.prebuffer_pct < 15.0:
            return (
                f"Fail-Fast: Pre-buffer stalled at {telemetry.prebuffer_pct:.1f}% "
                f"after {elapsed_sec:.1f}s (speed={effective_mbps:.1f} Mbps, peers={telemetry.active_peers})"
            )

    return None


class TorrServerClient:
    """Minimal HTTP REST client for TorrServer MatriX running on the NUC."""

    def __init__(self, base_url: str = "http://127.0.0.1:8090", timeout: float = 10.0) -> None:
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout

    def _post_json(self, path: str, payload: dict) -> dict:
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            f"{self.base_url}{path}",
            data=data,
            headers={"Content-Type": "application/json", "Accept": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            raw = resp.read().decode("utf-8", errors="replace").strip()
            return json.loads(raw) if raw else {}

    def ping(self) -> str:
        req = urllib.request.Request(f"{self.base_url}/echo")
        with urllib.request.urlopen(req, timeout=min(self.timeout, 5.0)) as resp:
            return resp.read().decode("utf-8", errors="replace").strip()

    def add_torrent(self, link: str, title: str = "", save_to_db: bool = False) -> dict:
        return self._post_json(
            "/torrents",
            {
                "action": "add",
                "link": link,
                "title": title,
                "save_to_db": save_to_db,
            },
        )

    def get_torrent(self, info_hash: str) -> dict:
        return self._post_json("/torrents", {"action": "get", "hash": info_hash})

    def drop_torrent(self, info_hash: str) -> None:
        try:
            self._post_json("/torrents", {"action": "drop", "hash": info_hash})
        except Exception:
            pass

    def remove_torrent(self, info_hash: str) -> None:
        self.drop_torrent(info_hash)
        try:
            self._post_json("/torrents", {"action": "rem", "hash": info_hash})
        except Exception:
            pass

    def list_torrents(self) -> List[dict]:
        data = self._post_json("/torrents", {"action": "list"})
        return data if isinstance(data, list) else []

    def stream_url(self, info_hash: str, file_id: int, file_name: str = "video.mkv") -> str:
        safe_name = urllib.parse.quote(file_name)
        return f"{self.base_url}/stream/{safe_name}?link={info_hash}&index={file_id}&play"

    def preload_url(self, info_hash: str, file_id: int, file_name: str = "video.mkv") -> str:
        safe_name = urllib.parse.quote(file_name)
        return f"{self.base_url}/stream/{safe_name}?link={info_hash}&index={file_id}&preload"

    def trigger_preload_async(
        self,
        info_hash: str,
        file_id: int,
        file_name: str = "video.mkv",
    ) -> threading.Thread:
        """Start TorrServer's sequential RAM preloader in a background thread."""
        url = self.preload_url(info_hash, file_id, file_name)

        def _worker() -> None:
            try:
                req = urllib.request.Request(url, method="GET")
                with urllib.request.urlopen(req, timeout=45.0) as resp:
                    resp.read(1024)
            except Exception:
                pass

        thread = threading.Thread(target=_worker, daemon=True)
        thread.start()
        return thread


def prepare_stream_with_fail_fast(
    client: TorrServerClient,
    candidate: TorrentCandidate,
    runtime_minutes: float = 120.0,
    prebuffer_mb: float = 25.0,
    fail_fast_timeout_sec: float = 16.0,
    metadata_timeout_sec: float = 10.0,
    max_prepare_sec: float = 45.0,
    poll_interval_sec: float = 0.5,
    on_telemetry: Optional[Callable[[TelemetrySnapshot], None]] = None,
    scored: Optional[ScoredCandidate] = None,
) -> PreparedStream:
    """Register torrent in TorrServer, monitor Pre-buffer + Fail-Fast, and return HTTP stream URL."""
    t_start = time.monotonic()
    magnet = candidate.magnet or f"magnet:?xt=urn:btih:{candidate.info_hash}"
    resp = client.add_torrent(magnet, title=candidate.title, save_to_db=False)
    info_hash = str(resp.get("hash") or candidate.info_hash).lower()

    # Initial estimated required bitrate (bytes/sec)
    est_size = candidate.size_bytes
    req_bps = (est_size / (runtime_minutes * 60.0)) if (est_size > 0 and runtime_minutes > 0) else 0.0
    target_bytes = int(prebuffer_mb * 1024 * 1024)

    preload_started = False
    selected_file: Optional[Tuple[int, str, int]] = None
    last_snapshot = TelemetrySnapshot(
        info_hash=info_hash,
        title=candidate.title,
        required_bitrate_bps=req_bps,
        target_prebuffer_bytes=target_bytes,
        phase="metadata",
        message="Connecting to peers & fetching torrent metadata...",
    )
    if on_telemetry:
        on_telemetry(last_snapshot)

    try:
        while True:
            elapsed = time.monotonic() - t_start
            try:
                info = client.get_torrent(info_hash)
            except Exception as exc:
                info = {"stat_string": f"poll error: {exc}"}

            file_stats = info.get("file_stats") or []
            if file_stats and selected_file is None:
                selected_file = select_video_file(
                    file_stats,
                    preferred_file_idx=candidate.file_idx,
                    preferred_filename=candidate.title,
                )
                if selected_file is not None:
                    fid, fname, flen = selected_file
                    if flen > 0 and runtime_minutes > 0:
                        req_bps = flen / (runtime_minutes * 60.0)
                    # Adapt pre-buffer target for smaller files (never require >20% of file, min 4 MB)
                    if flen > 0:
                        target_bytes = min(
                            int(prebuffer_mb * 1024 * 1024),
                            max(4 * 1024 * 1024, int(flen * 0.20)),
                        )
                    if not preload_started:
                        client.trigger_preload_async(info_hash, fid, fname)
                        preload_started = True

            preloaded = int(info.get("preloaded_bytes") or 0)
            preload_size = int(info.get("preload_size") or 0)
            loaded_size = int(info.get("loaded_size") or 0)
            effective_buffered = max(preloaded, loaded_size)
            dl_speed = float(info.get("download_speed") or 0.0)
            file_len = selected_file[2] if selected_file else int(info.get("torrent_size") or 0)

            phase = "prebuffering" if selected_file else "metadata"
            snapshot = TelemetrySnapshot(
                info_hash=info_hash,
                title=selected_file[1] if selected_file else candidate.title,
                stat=int(info.get("stat") or 0),
                stat_string=str(info.get("stat_string") or ""),
                active_peers=int(info.get("active_peers") or 0),
                connected_seeders=int(info.get("connected_seeders") or 0),
                total_peers=int(info.get("total_peers") or 0),
                download_speed_bps=dl_speed,
                required_bitrate_bps=req_bps,
                preloaded_bytes=effective_buffered,
                target_prebuffer_bytes=target_bytes,
                file_size_bytes=file_len,
                elapsed_sec=round(elapsed, 2),
                phase=phase,
                message=str(info.get("stat_string") or phase),
            )
            last_snapshot = snapshot
            if on_telemetry:
                on_telemetry(snapshot)

            # Ready condition: file resolved + pre-buffer filled
            torr_preload_done = (
                preload_size > 0
                and preloaded >= preload_size
                and effective_buffered >= min(target_bytes, 12 * 1024 * 1024)
            )
            if selected_file is not None and (effective_buffered >= target_bytes or torr_preload_done):
                fid, fname, flen = selected_file
                snapshot.phase = "ready"
                snapshot.message = (
                    f"Pre-buffer ready ({effective_buffered / (1024 * 1024):.1f} MB in {elapsed:.1f}s)"
                )
                if on_telemetry:
                    on_telemetry(snapshot)
                return PreparedStream(
                    info_hash=info_hash,
                    file_id=fid,
                    file_name=fname,
                    file_size_bytes=flen,
                    stream_url=client.stream_url(info_hash, fid, fname),
                    telemetry=snapshot,
                    candidate=scored,
                )

            # Fail-Fast evaluation
            ff_reason = evaluate_fail_fast(
                elapsed_sec=elapsed,
                telemetry=snapshot,
                fail_fast_timeout_sec=fail_fast_timeout_sec,
                metadata_timeout_sec=metadata_timeout_sec,
            )
            if ff_reason:
                snapshot.phase = "failed"
                snapshot.message = ff_reason
                if on_telemetry:
                    on_telemetry(snapshot)
                client.remove_torrent(info_hash)
                raise FailFastError(ff_reason, telemetry=snapshot)

            if elapsed >= max_prepare_sec:
                reason = (
                    f"Fail-Fast: Exceeded max pre-buffer wait ({max_prepare_sec:.0f}s) "
                    f"at {snapshot.prebuffer_pct:.1f}%"
                )
                snapshot.phase = "failed"
                snapshot.message = reason
                if on_telemetry:
                    on_telemetry(snapshot)
                client.remove_torrent(info_hash)
                raise FailFastError(reason, telemetry=snapshot)

            time.sleep(poll_interval_sec)
    except FailFastError:
        raise
    except Exception:
        client.remove_torrent(info_hash)
        raise


def prepare_best_candidate(
    ranked_candidates: List[ScoredCandidate],
    client: TorrServerClient,
    runtime_minutes: float = 120.0,
    prebuffer_mb: float = 20.0,
    fail_fast_timeout_sec: float = 14.0,
    metadata_timeout_sec: float = 10.0,
    max_attempts: int = 20,
    on_telemetry: Optional[Callable[[TelemetrySnapshot], None]] = None,
    on_candidate_attempt: Optional[Callable[[int, ScoredCandidate], None]] = None,
    on_candidate_failed: Optional[Callable[[int, ScoredCandidate, FailFastError], None]] = None,
) -> PreparedStream:
    """Try ranked torrent candidates in order, failing fast and auto-falling back."""
    if not ranked_candidates:
        raise FailFastError("No playable torrent candidates available after quality filtering.")

    last_error: Optional[FailFastError] = None
    attempts = ranked_candidates[:max_attempts]
    for idx, scored in enumerate(attempts, start=1):
        if on_candidate_attempt:
            on_candidate_attempt(idx, scored)
        try:
            return prepare_stream_with_fail_fast(
                client=client,
                candidate=scored.candidate,
                runtime_minutes=runtime_minutes,
                prebuffer_mb=prebuffer_mb,
                fail_fast_timeout_sec=fail_fast_timeout_sec,
                metadata_timeout_sec=metadata_timeout_sec,
                on_telemetry=on_telemetry,
                scored=scored,
            )
        except FailFastError as exc:
            last_error = exc
            if on_candidate_failed:
                on_candidate_failed(idx, scored, exc)
            continue

    assert last_error is not None
    raise FailFastError(
        f"All {len(attempts)} candidates failed Fail-Fast checks. Last error: {last_error.reason}",
        telemetry=last_error.telemetry,
    )


def race_candidate_wave(
    wave: List[ScoredCandidate],
    client: TorrServerClient,
    runtime_minutes: float = 120.0,
    prebuffer_mb: float = 20.0,
    wave_timeout_sec: float = 14.0,
    poll_interval_sec: float = 0.6,
    cancel_event: Optional[threading.Event] = None,
    on_telemetry: Optional[Callable[[TelemetrySnapshot], None]] = None,
    on_wave_telemetry: Optional[Callable[[List[dict]], None]] = None,
    rank_offset: int = 0,
) -> PreparedStream:
    """Race up to N (typically 3) torrents in parallel on TorrServer; first healthy stream wins.

    Immediately removes all losing torrents from TorrServer RAM so 100% of bandwidth
    and cache go to the winning swarm.
    """
    if not wave:
        raise FailFastError("Empty candidate wave.")

    t_start = time.monotonic()
    entries = []
    all_slots = []
    seen_hashes = set()

    for idx, sc in enumerate(wave):
        c = sc.candidate
        if c.info_hash in seen_hashes:
            continue
        seen_hashes.add(c.info_hash)
        slot_no = len(all_slots) + 1
        rank_no = rank_offset + idx + 1
        req_bps = (c.size_bytes / (runtime_minutes * 60.0)) if (c.size_bytes > 0 and runtime_minutes > 0) else 0.0
        magnet = c.magnet or f"magnet:?xt=urn:btih:{c.info_hash}"
        try:
            resp = client.add_torrent(magnet, title=c.title, save_to_db=False)
            ih = str(resp.get("hash") or c.info_hash).lower()
            entry = {
                "slot": slot_no,
                "rank": rank_no,
                "scored": sc,
                "candidate": c,
                "hash": ih,
                "req_bps": req_bps,
                "target_bytes": int(prebuffer_mb * 1024 * 1024),
                "selected_file": None,
                "preload_started": False,
                "last_snap": None,
                "add_failed": False,
            }
            entries.append(entry)
            all_slots.append(entry)
        except Exception:
            all_slots.append(
                {
                    "slot": slot_no,
                    "rank": rank_no,
                    "scored": sc,
                    "candidate": c,
                    "hash": c.info_hash.lower(),
                    "req_bps": req_bps,
                    "target_bytes": int(prebuffer_mb * 1024 * 1024),
                    "selected_file": None,
                    "preload_started": False,
                    "last_snap": None,
                    "add_failed": True,
                }
            )

    def _emit_wave(
        elapsed_sec: float,
        leader_hash: Optional[str] = None,
        win_hash: Optional[str] = None,
        timed_out: bool = False,
    ) -> None:
        if not on_wave_telemetry:
            return
        items: List[dict] = []
        for e in all_slots:
            snap: Optional[TelemetrySnapshot] = e["last_snap"]
            sc: ScoredCandidate = e["scored"]
            cand = e["candidate"]
            ih = e["hash"]
            if e["add_failed"]:
                phase = "failed"
            elif win_hash:
                phase = "ready" if ih == win_hash else "dropped"
            elif timed_out:
                phase = "failed"
            elif snap is not None:
                phase = snap.phase
            else:
                phase = "metadata"

            req_mbps = (
                snap.required_bitrate_mbps
                if snap is not None
                else (e["req_bps"] * 8.0) / 1_000_000.0
            )
            items.append(
                {
                    "slot": e["slot"],
                    "rank": e["rank"],
                    "info_hash": ih,
                    "hash_short": ih[:8],
                    "title": (snap.title if snap is not None else cand.title) or ih[:8],
                    "size_gb": round(sc.size_gb, 1),
                    "resolution": sc.tags.resolution,
                    "hdr": "+".join(sc.tags.hdr_formats) if sc.tags.hdr_formats else "SDR",
                    "audio_codec": sc.tags.audio_codec,
                    "needs_audio_remux": sc.tags.needs_audio_remux,
                    "provider": cand.provider,
                    "seeders_adv": cand.seeders,
                    "active_peers": snap.active_peers if snap is not None else 0,
                    "connected_seeders": snap.connected_seeders if snap is not None else 0,
                    "total_peers": snap.total_peers if snap is not None else 0,
                    "download_speed_mbps": round(snap.download_speed_mbps, 2) if snap is not None else 0.0,
                    "download_speed_mbs": round(snap.download_speed_mbs, 2) if snap is not None else 0.0,
                    "required_bitrate_mbps": round(req_mbps, 2),
                    "preloaded_bytes": snap.preloaded_bytes if snap is not None else 0,
                    "target_prebuffer_bytes": snap.target_prebuffer_bytes if snap is not None else e["target_bytes"],
                    "prebuffer_pct": round(snap.prebuffer_pct, 1) if snap is not None else 0.0,
                    "elapsed_sec": round(elapsed_sec, 1),
                    "phase": phase,
                    "is_winner": bool(win_hash and ih == win_hash),
                    "is_leader": bool((not win_hash) and leader_hash and ih == leader_hash),
                }
            )
        on_wave_telemetry(items)

    if not entries:
        _emit_wave(0.0, timed_out=True)
        raise FailFastError("Could not register any torrent in wave on TorrServer.")

    _emit_wave(0.0)

    winner_hash: Optional[str] = None
    try:
        while True:
            if cancel_event and cancel_event.is_set():
                raise InterruptedError("Cancelled by user")

            elapsed = time.monotonic() - t_start
            best_snap: Optional[TelemetrySnapshot] = None
            best_rank_key = (-1.0, -1.0, -1)

            for e in entries:
                if cancel_event and cancel_event.is_set():
                    raise InterruptedError("Cancelled by user")
                try:
                    info = client.get_torrent(e["hash"])
                except Exception:
                    continue

                file_stats = info.get("file_stats") or []
                if file_stats and e["selected_file"] is None:
                    sel = select_video_file(
                        file_stats,
                        preferred_file_idx=e["candidate"].file_idx,
                        preferred_filename=e["candidate"].title,
                    )
                    if sel is not None:
                        e["selected_file"] = sel
                        fid, fname, flen = sel
                        if flen > 0 and runtime_minutes > 0:
                            e["req_bps"] = flen / (runtime_minutes * 60.0)
                        if flen > 0:
                            # Adaptive pre-buffer: ~6s of movie bitrate, clamped to [6 MB, prebuffer_mb]
                            six_sec_bytes = int(e["req_bps"] * 6.0) if e["req_bps"] > 0 else int(prebuffer_mb * 1024 * 1024)
                            adaptive_target = max(6 * 1024 * 1024, min(int(prebuffer_mb * 1024 * 1024), six_sec_bytes))
                            e["target_bytes"] = min(
                                adaptive_target,
                                max(4 * 1024 * 1024, int(flen * 0.20)),
                            )
                        if not e["preload_started"]:
                            client.trigger_preload_async(e["hash"], fid, fname)
                            e["preload_started"] = True

                preloaded = int(info.get("preloaded_bytes") or 0)
                loaded_size = int(info.get("loaded_size") or 0)
                buffered = max(preloaded, loaded_size)
                dl_speed = float(info.get("download_speed") or 0.0)
                sel = e["selected_file"]
                flen = sel[2] if sel else int(info.get("torrent_size") or 0)

                snap = TelemetrySnapshot(
                    info_hash=e["hash"],
                    title=sel[1] if sel else e["candidate"].title,
                    stat=int(info.get("stat") or 0),
                    stat_string=str(info.get("stat_string") or ""),
                    active_peers=int(info.get("active_peers") or 0),
                    connected_seeders=int(info.get("connected_seeders") or 0),
                    total_peers=int(info.get("total_peers") or 0),
                    download_speed_bps=dl_speed,
                    required_bitrate_bps=e["req_bps"],
                    preloaded_bytes=buffered,
                    target_prebuffer_bytes=e["target_bytes"],
                    file_size_bytes=flen,
                    elapsed_sec=round(elapsed, 2),
                    phase="prebuffering" if sel else "metadata",
                    message=str(info.get("stat_string") or "racing"),
                )
                e["last_snap"] = snap

                # Track the leading contender in the wave for live UI telemetry
                rank_key = (snap.prebuffer_pct, snap.download_speed_bps, snap.active_peers)
                if rank_key > best_rank_key:
                    best_rank_key = rank_key
                    best_snap = snap

                # Winner check: file selected + pre-buffer reached + speed healthy enough to sustain playback
                avg_bps = buffered / max(elapsed, 1.0)
                eff_bps = max(dl_speed, avg_bps)
                speed_ok = (e["req_bps"] <= 0) or (eff_bps >= e["req_bps"] * 0.70) or (buffered >= e["target_bytes"] * 1.5)
                if sel is not None and buffered >= e["target_bytes"] and speed_ok:
                    winner_hash = e["hash"]
                    snap.phase = "ready"
                    snap.message = f"Winner ready ({buffered / (1024 * 1024):.1f} MB in {elapsed:.1f}s)"
                    if on_telemetry:
                        on_telemetry(snap)
                    _emit_wave(elapsed, win_hash=winner_hash)
                    return PreparedStream(
                        info_hash=e["hash"],
                        file_id=sel[0],
                        file_name=sel[1],
                        file_size_bytes=sel[2],
                        stream_url=client.stream_url(e["hash"], sel[0], sel[1]),
                        telemetry=snap,
                        candidate=e["scored"],
                    )

            if best_snap and on_telemetry:
                on_telemetry(best_snap)
            _emit_wave(elapsed, leader_hash=best_snap.info_hash if best_snap else None)

            # Smart wave patience:
            # 1. Cut truly dead waves (0 bytes buffered & 0 speed across all 3 torrents) quickly at ~10.5s
            # 2. NEVER kill an actively downloading healthy swarm (even if still at 10-19% pre-buffer!)
            any_data = any(
                (e["last_snap"] is not None)
                and (e["last_snap"].preloaded_bytes > 0 or e["last_snap"].download_speed_bps > 0)
                for e in entries
            )
            dead_cutoff = min(wave_timeout_sec, max(wave_timeout_sec * 0.72, 10.5)) if wave_timeout_sec >= 8.0 else wave_timeout_sec
            leader_fast_enough = bool(
                best_snap
                and best_snap.active_peers >= 1
                and best_snap.download_speed_bps > 0
                and (
                    best_snap.required_bitrate_bps <= 0
                    or best_snap.download_speed_bps >= best_snap.required_bitrate_bps * 0.85
                )
            )
            leader_warming = bool(
                best_snap
                and best_snap.active_peers >= 1
                and best_snap.download_speed_bps > 0
                and (
                    best_snap.prebuffer_pct >= 25.0
                    or (
                        best_snap.required_bitrate_bps > 0
                        and best_snap.download_speed_bps >= best_snap.required_bitrate_bps * 0.55
                    )
                )
            )
            if not any_data and elapsed >= dead_cutoff:
                eff_timeout = dead_cutoff
            elif leader_fast_enough:
                eff_timeout = wave_timeout_sec + 18.0
            elif leader_warming:
                eff_timeout = wave_timeout_sec + 10.0
            else:
                eff_timeout = wave_timeout_sec
            if elapsed >= eff_timeout:
                _emit_wave(elapsed, timed_out=True)
                summary = (
                    f"best={best_snap.download_speed_mbps:.1f}Mbps/{best_snap.required_bitrate_mbps:.1f}Mbps ({best_snap.prebuffer_pct:.0f}%, peers={best_snap.active_peers})"
                    if best_snap
                    else "no peers"
                )
                raise FailFastError(
                    f"Fail-Fast wave ({len(entries)} parallel) timed out after {elapsed:.1f}s ({summary})",
                    telemetry=best_snap,
                    failed_hashes=[e["hash"] for e in entries],
                )

            time.sleep(poll_interval_sec)
    finally:
        # Immediately drop all losing torrents from TorrServer RAM
        for e in entries:
            if e["hash"] != winner_hash:
                client.remove_torrent(e["hash"])


def race_candidates_for_download(
    ranked_candidates: List[ScoredCandidate],
    client: TorrServerClient,
    runtime_minutes: float = 120.0,
    wave_size: int = 3,
    probe_timeout_sec: float = 20.0,
    min_sustained_bps: float = 250_000.0,  # ~2 Mbps (0.25 MB/s) is plenty for background download
    min_downloaded_bytes: int = 2 * 1024 * 1024,
    max_attempts: int = 18,
    poll_interval_sec: float = 0.6,
    cancel_event: Optional[threading.Event] = None,
    on_wave_telemetry: Optional[Callable[[List[dict]], None]] = None,
) -> PreparedStream:
    """Redesigned Torrent Race optimized for full server pre-downloads (NOT live TV streaming).

    Unlike `race_candidate_wave` (which requires >=70% of real-time video bitrate for instant
    playback), full-file pre-downloads prioritize **sustained downloadability & swarm availability**:
    - Races candidates in parallel waves (default 3 at a time).
    - Accepts any swarm that resolves its video file AND shows sustained movement
      (`download_speed >= 250 KB/s` or `>= 2 MB` downloaded), allowing slower/rarer 4K releases
      to download reliably to disk in the background.
    - Immediately removes all losing torrents from TorrServer RAM once a winner is picked.
    """
    if not ranked_candidates:
        raise FailFastError("No playable torrent candidates available for download.")

    attempts = ranked_candidates[:max_attempts]
    last_reason = "No responsive torrent swarm found for download."
    failed_all: List[str] = []

    for wave_start in range(0, len(attempts), max(1, wave_size)):
        if cancel_event and cancel_event.is_set():
            raise InterruptedError("Cancelled by user")

        wave = attempts[wave_start : wave_start + max(1, wave_size)]
        t_start = time.monotonic()
        entries = []
        seen_hashes = set()

        for idx, sc in enumerate(wave):
            c = sc.candidate
            ih_low = c.info_hash.lower()
            if ih_low in seen_hashes:
                continue
            seen_hashes.add(ih_low)
            magnet = c.magnet or f"magnet:?xt=urn:btih:{c.info_hash}"
            try:
                resp = client.add_torrent(magnet, title=c.title, save_to_db=False)
                ih = str(resp.get("hash") or ih_low).lower()
                entries.append(
                    {
                        "slot": len(entries) + 1,
                        "rank": wave_start + idx + 1,
                        "scored": sc,
                        "candidate": c,
                        "hash": ih,
                        "selected_file": None,
                        "preload_started": False,
                        "last_snap": None,
                    }
                )
            except Exception:
                failed_all.append(ih_low)

        if not entries:
            continue

        winner_hash: Optional[str] = None
        try:
            while True:
                if cancel_event and cancel_event.is_set():
                    raise InterruptedError("Cancelled by user")

                elapsed = time.monotonic() - t_start
                wave_items: List[dict] = []
                best_entry = None
                best_key = (-1, -1.0, -1)

                for e in entries:
                    try:
                        info = client.get_torrent(e["hash"])
                    except Exception:
                        continue

                    file_stats = info.get("file_stats") or []
                    if file_stats and e["selected_file"] is None:
                        sel = select_video_file(
                            file_stats,
                            preferred_file_idx=e["candidate"].file_idx,
                            preferred_filename=e["candidate"].title,
                        )
                        if sel is not None:
                            e["selected_file"] = sel
                            if not e["preload_started"]:
                                client.trigger_preload_async(e["hash"], sel[0], sel[1])
                                e["preload_started"] = True

                    preloaded = int(info.get("preloaded_bytes") or 0)
                    loaded_size = int(info.get("loaded_size") or 0)
                    buffered = max(preloaded, loaded_size)
                    dl_speed = float(info.get("download_speed") or 0.0)
                    active_peers = int(info.get("active_peers") or 0)
                    connected_seeders = int(info.get("connected_seeders") or 0)
                    total_peers = int(info.get("total_peers") or 0)
                    sel = e["selected_file"]
                    flen = sel[2] if sel else int(info.get("torrent_size") or 0)

                    snap = TelemetrySnapshot(
                        info_hash=e["hash"],
                        title=sel[1] if sel else e["candidate"].title,
                        stat=int(info.get("stat") or 0),
                        stat_string=str(info.get("stat_string") or ""),
                        active_peers=active_peers,
                        connected_seeders=connected_seeders,
                        total_peers=total_peers,
                        download_speed_bps=dl_speed,
                        required_bitrate_bps=min_sustained_bps,
                        preloaded_bytes=buffered,
                        target_prebuffer_bytes=min_downloaded_bytes,
                        file_size_bytes=flen,
                        elapsed_sec=round(elapsed, 2),
                        phase="probing" if sel else "metadata",
                        message="Download swarm probe",
                    )
                    e["last_snap"] = snap

                    wave_items.append(
                        {
                            "slot": e["slot"],
                            "rank": e["rank"],
                            "info_hash": e["hash"],
                            "hash_short": e["hash"][:8],
                            "title": snap.title,
                            "active_peers": active_peers,
                            "connected_seeders": connected_seeders,
                            "download_speed_mbs": round(snap.download_speed_mbs, 2),
                            "preloaded_bytes": buffered,
                            "phase": snap.phase,
                        }
                    )

                    # Winner criteria for background full download:
                    # File resolved AND (downloaded >= min_downloaded_bytes OR healthy peers + sustained speed)
                    avg_bps = buffered / max(elapsed, 1.0)
                    eff_bps = max(dl_speed, avg_bps)
                    has_file = sel is not None and sel[2] > 0
                    if has_file and (
                        buffered >= min_downloaded_bytes
                        or (active_peers >= 1 and eff_bps >= min_sustained_bps and buffered >= 256 * 1024)
                    ):
                        winner_hash = e["hash"]
                        snap.phase = "ready"
                        snap.message = (
                            f"Download swarm locked ({snap.download_speed_mbs:.2f} MB/s, peers={active_peers})"
                        )
                        if on_wave_telemetry:
                            on_wave_telemetry(wave_items)
                        return PreparedStream(
                            info_hash=e["hash"],
                            file_id=sel[0],
                            file_name=sel[1],
                            file_size_bytes=sel[2],
                            stream_url=client.stream_url(e["hash"], sel[0], sel[1]),
                            telemetry=snap,
                            candidate=e["scored"],
                        )

                    # Track best partial candidate in case wave times out with a slow-but-alive swarm
                    score_key = (1 if has_file else 0, eff_bps, buffered)
                    if score_key > best_key:
                        best_key = score_key
                        best_entry = e

                if on_wave_telemetry and wave_items:
                    on_wave_telemetry(wave_items)

                if elapsed >= probe_timeout_sec:
                    # If any entry in this wave resolved its file and moved actual bytes (>128 KB), accept it!
                    if (
                        best_entry is not None
                        and best_entry["selected_file"] is not None
                        and best_entry["last_snap"] is not None
                        and (
                            best_entry["last_snap"].preloaded_bytes >= 128 * 1024
                            or best_entry["last_snap"].download_speed_bps >= 50_000.0
                        )
                    ):
                        sel = best_entry["selected_file"]
                        snap = best_entry["last_snap"]
                        winner_hash = best_entry["hash"]
                        snap.phase = "ready"
                        snap.message = f"Slow-but-alive download swarm locked ({snap.download_speed_mbs:.2f} MB/s)"
                        return PreparedStream(
                            info_hash=best_entry["hash"],
                            file_id=sel[0],
                            file_name=sel[1],
                            file_size_bytes=sel[2],
                            stream_url=client.stream_url(best_entry["hash"], sel[0], sel[1]),
                            telemetry=snap,
                            candidate=best_entry["scored"],
                        )

                    failed_all.extend(e["hash"] for e in entries)
                    last_reason = (
                        f"Download wave #{(wave_start // max(1, wave_size)) + 1} found no responsive swarm "
                        f"after {elapsed:.1f}s"
                    )
                    break

                time.sleep(poll_interval_sec)
        finally:
            for e in entries:
                if e["hash"] != winner_hash:
                    client.remove_torrent(e["hash"])

    raise FailFastError(last_reason, failed_hashes=failed_all)
