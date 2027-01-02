"""Phase 3 End-to-End CLI: Search -> Quality Score -> Hebrew Subtitles -> P2P Pre-buffer/Fail-Fast -> TV Cast.

Example usage on the NUC (10.0.1.238):
  python3 stream_cli.py "Inception" --tv-ip 10.0.1.197 --advertised-host 10.0.1.238 --keep-alive 45
  python3 stream_cli.py "Inception" --search-only --top 10
  python3 stream_cli.py "Inception" --inject-dead-first --fail-fast-sec 10 --keep-alive 30
"""

from __future__ import annotations

import argparse
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import List, Optional

from audio_proxy import format_dlna_time
from config import Config
from dlna_client import DLNAClient, discover_ssdp, fetch_control_url
from media_probe import PlaybackDecision, decide_playback, probe_media
from media_search import (
    MediaTitle,
    fetch_all_torrent_streams,
    fetch_prowlarr_streams,
    fetch_torrentio_streams,
    get_title_metadata,
    search_titles,
)
from media_server import MediaServer, guess_mime_type
from p2p_engine import (
    FailFastError,
    PreparedStream,
    TelemetrySnapshot,
    TorrServerClient,
    prepare_best_candidate,
)
from quality_scorer import ScoredCandidate, TorrentCandidate, rank_candidates, score_candidate
from subtitles import fetch_and_download_hebrew_subtitle
from tv_control import get_tv_info, wake_on_lan


def _format_candidate_line(idx: int, item: ScoredCandidate) -> str:
    c = item.candidate
    t = item.tags
    if item.blocked:
        return (
            f"  [BLOCKED] {c.title[:68]} | {item.size_gb:.1f}GB | peers={c.seeders} "
            f"| reason={item.block_reason}"
        )
    hdr = "+".join(t.hdr_formats) if t.hdr_formats else "SDR"
    remux_tag = " [AudioRemux]" if t.needs_audio_remux else " [DirectAudio]"
    return (
        f"  #{idx:<2} score={item.score:5.1f} | {t.resolution:<5} {hdr:<11} "
        f"{t.video_codec:<4} {t.audio_codec:<10}{remux_tag} | "
        f"{item.size_gb:5.1f}GB (~{t.estimated_bitrate_mbps:4.1f}Mbps) | "
        f"seed={c.seeders:<4} | {c.provider} | {c.title[:58]}"
    )


def main(argv: Optional[List[str]] = None) -> int:
    cfg = Config()
    parser = argparse.ArgumentParser(
        description="smart-media Phase 3: Quality-Ranked P2P Streamer + Hebrew Subs -> Samsung QE65Q80T"
    )
    parser.add_argument("query", help="Movie/series title or IMDb ID (e.g., 'Inception' or 'tt1375666')")
    parser.add_argument("--type", dest="media_type", choices=("movie", "series"), default="movie")
    parser.add_argument("--season", type=int, default=None, help="Season number (for series)")
    parser.add_argument("--episode", type=int, default=None, help="Episode number (for series)")
    parser.add_argument("--search-only", action="store_true", help="Only search, score, and print results")
    parser.add_argument("--show-blocked", action="store_true", help="Also show blocked (DV-only / AV1 / CAM) items")
    parser.add_argument("--top", type=int, default=10, help="Number of ranked candidates to display")
    parser.add_argument("--pick", type=int, default=1, help="1-based rank index to start trying from (default: 1)")
    parser.add_argument("--max-attempts", type=int, default=4, help="Max torrent fallback attempts on Fail-Fast")
    parser.add_argument("--prebuffer-mb", type=float, default=20.0, help="Pre-buffer target in MB before TV Play")
    parser.add_argument("--fail-fast-sec", type=float, default=12.0, help="Fail-Fast timeout in seconds (10-15s)")
    parser.add_argument("--metadata-timeout-sec", type=float, default=10.0, help="Metadata timeout in seconds")
    parser.add_argument("--torrserver-url", default=cfg.torrserver_url, help="TorrServer base URL")
    parser.add_argument("--tv-ip", default=cfg.tv_ip, help="Samsung TV IP address")
    parser.add_argument("--wake-mac", default="", help="Optional TV MAC address for Wake-on-LAN")
    parser.add_argument("--control-url", default="", help="Direct AVTransport controlURL (skips SSDP)")
    parser.add_argument("--advertised-host", default=cfg.advertised_host, help="NUC LAN IP reachable by TV")
    parser.add_argument("--port", type=int, default=cfg.server_port, help="Local MediaServer HTTP port")
    parser.add_argument("--no-subtitles", action="store_true", help="Skip automatic Hebrew subtitle download")
    parser.add_argument("--srt", default="", help="Optional manual local .srt path instead of auto-fetch")
    parser.add_argument("--no-play", action="store_true", help="Stop after Pre-buffer + ffprobe (do not cast to TV)")
    parser.add_argument(
        "--inject-dead-first",
        action="store_true",
        help="Prepend a synthetic dead torrent (0 peers) as #1 to prove live Fail-Fast + automatic fallback",
    )
    parser.add_argument("--keep-alive", type=int, default=45, help="Seconds to keep streaming server alive after Play")
    parser.add_argument("--test-seek", type=float, default=None, help="Optional seek target in seconds after playback starts")
    parser.add_argument("--verbose", action="store_true", help="Log incoming HTTP requests from the TV")
    args = parser.parse_args(argv)

    t_overall = time.monotonic()

    # 1. Resolve Title -> IMDb ID + Runtime
    print(f"[SEARCH] Looking up '{args.query}' ({args.media_type})...", flush=True)
    titles = search_titles(args.query, media_type=args.media_type)
    if not titles:
        print(f"ERROR: No title matches found for '{args.query}'.", file=sys.stderr)
        return 1

    chosen: MediaTitle = titles[0]
    full_meta = get_title_metadata(chosen.imdb_id, media_type=args.media_type)
    if full_meta:
        chosen = full_meta
    print(
        f"[META] {chosen.name} ({chosen.year}) | imdb={chosen.imdb_id} | runtime={chosen.runtime_minutes:.0f} min",
        flush=True,
    )

    # 2. Fetch Torrents (Torrentio + TorrentsDB in parallel + optional Prowlarr)
    candidates: List[TorrentCandidate] = []
    try:
        candidates.extend(
            fetch_all_torrent_streams(
                chosen.imdb_id,
                media_type=args.media_type,
                season=args.season,
                episode=args.episode,
            )
        )
    except Exception as exc:
        print(f"[SEARCH] Warning: Torrent lookup failed: {exc}", flush=True)

    if cfg.prowlarr_url and cfg.prowlarr_api_key:
        try:
            candidates.extend(
                fetch_prowlarr_streams(chosen.name, base_url=cfg.prowlarr_url, api_key=cfg.prowlarr_api_key)
            )
        except Exception as exc:
            print(f"[SEARCH] Warning: Prowlarr lookup failed: {exc}", flush=True)

    if not candidates:
        print("ERROR: No torrent streams found.", file=sys.stderr)
        return 2

    # 3. Quality Scoring & Hard Compatibility Filtering (QE65Q80T)
    all_scored = rank_candidates(
        candidates,
        runtime_minutes=chosen.runtime_minutes,
        require_seeders=True,
        include_blocked=True,
    )
    playable = [s for s in all_scored if not s.blocked]
    blocked = [s for s in all_scored if s.blocked]

    print(
        f"[SCORE] Total={len(all_scored)} | Playable={len(playable)} | Blocked(DV-only/AV1/CAM/dead)={len(blocked)}",
        flush=True,
    )
    for idx, item in enumerate(playable[: args.top], start=1):
        print(_format_candidate_line(idx, item), flush=True)
    if args.show_blocked and blocked:
        print("[BLOCKED SAMPLE]", flush=True)
        for item in blocked[:5]:
            print(_format_candidate_line(0, item), flush=True)

    if args.search_only:
        return 0

    if not playable:
        print("ERROR: All torrents were blocked for Samsung QE65Q80T compatibility.", file=sys.stderr)
        return 3

    start_idx = max(0, args.pick - 1)
    queue = list(playable[start_idx:])

    if args.inject_dead_first:
        dead = TorrentCandidate(
            title=f"{chosen.name}.2160p.HDR10.DEAD_TORRENT_TEST.mkv",
            info_hash="0123456789abcdef0123456789abcdef01234567",
            size_bytes=12 * 1024 ** 3,
            seeders=1,  # fake advertised seeder to prove live Fail-Fast catches dead swarm
            provider="DeadTest",
            raw_description="4k HDR10 HEVC",
        )
        dead_scored = score_candidate(dead, runtime_minutes=chosen.runtime_minutes, require_seeders=False)
        queue.insert(0, dead_scored)
        print("[FAIL-FAST TEST] Injected dead torrent as candidate #1 to verify live Fail-Fast + fallback.", flush=True)

    # 4. Check TorrServer Health
    ts_client = TorrServerClient(base_url=args.torrserver_url)
    try:
        ts_ver = ts_client.ping()
        print(f"[P2P] Connected to TorrServer ({ts_ver}) at {args.torrserver_url}", flush=True)
    except Exception as exc:
        print(f"ERROR: TorrServer unreachable at {args.torrserver_url}: {exc}", file=sys.stderr)
        return 4

    # 5. Fetch Hebrew Subtitles (OpenSubtitles v3 / API)
    srt_path: Optional[Path] = None
    sub_tmpdir: Optional[tempfile.TemporaryDirectory] = None
    if args.srt:
        srt_path = Path(args.srt)
        if not srt_path.is_file():
            print(f"ERROR: Provided subtitle file not found: {srt_path}", file=sys.stderr)
            return 5
    elif not args.no_subtitles:
        sub_tmpdir = tempfile.TemporaryDirectory(prefix="smart_media_subs_")
        release_hint = queue[0].candidate.title if queue else chosen.name
        print(f"[SUBS] Fetching Hebrew .srt for {chosen.imdb_id}...", flush=True)
        srt_path = fetch_and_download_hebrew_subtitle(
            imdb_id=chosen.imdb_id,
            dest_dir=Path(sub_tmpdir.name),
            media_type=args.media_type,
            season=args.season,
            episode=args.episode,
            release_hint=release_hint,
            filename_stem=f"{chosen.imdb_id}",
            api_key=cfg.opensubtitles_api_key or None,
        )
        if srt_path:
            print(f"[SUBS] Downloaded Hebrew subtitles: {srt_path} ({srt_path.stat().st_size} bytes)", flush=True)
        else:
            print("[SUBS] Warning: No Hebrew subtitle found; continuing without subtitles.", flush=True)

    # 6. Pre-buffer with Fail-Fast + Automatic Fallback
    last_log_t = [0.0]

    def _on_attempt(attempt_no: int, sc: ScoredCandidate) -> None:
        print(
            f"[P2P] Attempt #{attempt_no}: {sc.candidate.title} "
            f"(score={sc.score}, seeders={sc.candidate.seeders}, {sc.size_gb:.1f}GB)",
            flush=True,
        )
        last_log_t[0] = 0.0

    def _on_telemetry(snap: TelemetrySnapshot) -> None:
        now = time.monotonic()
        if snap.phase in ("ready", "failed") or (now - last_log_t[0] >= 2.0):
            last_log_t[0] = now
            print(
                f"[TELEMETRY] {snap.phase.upper():<12} | t={snap.elapsed_sec:4.1f}s | "
                f"peers={snap.active_peers}/{snap.total_peers} (seed={snap.connected_seeders}) | "
                f"speed={snap.download_speed_mbps:5.1f} Mbps (req={snap.required_bitrate_mbps:4.1f} Mbps) | "
                f"buffer={snap.preloaded_bytes / (1024 * 1024):5.1f}/{snap.target_prebuffer_bytes / (1024 * 1024):.0f} MB "
                f"({snap.prebuffer_pct:5.1f}%)",
                flush=True,
            )

    def _on_failed(attempt_no: int, sc: ScoredCandidate, err: FailFastError) -> None:
        print(f"[FAIL-FAST] Candidate #{attempt_no} aborted: {err.reason}", flush=True)
        print("[FAIL-FAST] Automatically switching to next ranked candidate...", flush=True)

    prepared: Optional[PreparedStream] = None
    try:
        prepared = prepare_best_candidate(
            ranked_candidates=queue,
            client=ts_client,
            runtime_minutes=chosen.runtime_minutes,
            prebuffer_mb=args.prebuffer_mb,
            fail_fast_timeout_sec=args.fail_fast_sec,
            metadata_timeout_sec=args.metadata_timeout_sec,
            max_attempts=args.max_attempts,
            on_telemetry=_on_telemetry,
            on_candidate_attempt=_on_attempt,
            on_candidate_failed=_on_failed,
        )
        print(
            f"[P2P] Ready! file='{prepared.file_name}' ({prepared.file_size_bytes / (1024**3):.2f} GB) "
            f"in {time.monotonic() - t_overall:.1f}s total",
            flush=True,
        )

        # 7. Probe Stream Codecs (Phase 2: Passthrough vs Audio-Only Remux)
        duration_sec = chosen.runtime_minutes * 60.0
        decision = PlaybackDecision(mode="passthrough", reason="Default passthrough.")
        try:
            media_info = probe_media(prepared.stream_url)
            if media_info.duration_sec > 0:
                duration_sec = media_info.duration_sec
            decision = decide_playback(media_info)
            vid_desc = (
                f"{media_info.video.codec_name} {media_info.video.width}x{media_info.video.height}"
                if media_info.video
                else "none"
            )
            aud_desc = ", ".join(
                f"#{a.index}:{a.codec_name}({a.channels}ch)" for a in media_info.audio_streams
            ) or "none"
            print(f"[PROBE] duration={duration_sec:.1f}s | video={vid_desc} | audio=[{aud_desc}]", flush=True)
            if decision.dolby_vision_warning:
                print("[PROBE] WARNING: Dolby Vision without HDR10 fallback detected by ffprobe!", flush=True)
            print(f"[DECISION] mode={decision.mode} | {decision.reason}", flush=True)
        except Exception as exc:
            print(f"[PROBE] Warning: ffprobe failed ({exc}); falling back to passthrough.", flush=True)

        if args.no_play:
            print(f"[DONE] --no-play set. Upstream stream URL: {prepared.stream_url}", flush=True)
            return 0

        # 8. Wake TV (optional) & Resolve DLNA controlURL
        if args.wake_mac:
            print(f"[WoL] Sending magic packet to {args.wake_mac}...", flush=True)
            wake_on_lan(args.wake_mac, tv_ip=args.tv_ip)
            if args.tv_ip:
                deadline = time.time() + 18.0
                while time.time() < deadline:
                    try:
                        get_tv_info(args.tv_ip, timeout=2.0)
                        time.sleep(2.0)
                        break
                    except Exception:
                        time.sleep(1.0)

        control_url = args.control_url
        if not control_url:
            if args.tv_ip:
                control_url = f"http://{args.tv_ip}:9197/upnp/control/AVTransport1"
                try:
                    info = get_tv_info(args.tv_ip, timeout=3.0)
                    print(f"[TV] {info.name} | model={info.model_name} | OS={info.os_name}", flush=True)
                except Exception:
                    pass
            else:
                devices = discover_ssdp()
                for dev in devices:
                    found = fetch_control_url(dev.location)
                    if found:
                        control_url = found
                        break
        if not control_url:
            print("ERROR: Could not determine TV DLNA controlURL.", file=sys.stderr)
            return 6

        # 9. Start MediaServer Proxy (Direct Play or Phase 2 Audio-Only Remux) & Cast to TV
        use_remux = decision.mode == "audio_remux"
        with MediaServer(
            upstream_video_url=prepared.stream_url,
            upstream_video_name=prepared.file_name,
            subtitle_path=srt_path,
            port=args.port,
            advertised_host=args.advertised_host,
            verbose=args.verbose,
            timeseek_decision=decision if use_remux else None,
            duration_sec=duration_sec,
        ) as server:
            if use_remux:
                dlna_url = server.timeseek_url
                mime_type = "video/mp2t"
                dlna_flags = "DLNA.ORG_OP=10;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000"
            else:
                dlna_url = server.video_url
                mime_type = guess_mime_type(Path(prepared.file_name))
                dlna_flags = "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000"

            dur_str = format_dlna_time(duration_sec) if duration_sec > 0 else None
            print(f"[DLNA] Casting ({'Audio-Only Remux' if use_remux else 'Direct Play'}): {dlna_url}", flush=True)
            if server.subtitle_url:
                print(f"[DLNA] Subtitles: {server.subtitle_url}", flush=True)

            client = DLNAClient(control_url)
            try:
                client.stop()
            except Exception:
                pass
            client.set_av_transport_uri(
                uri=dlna_url,
                title=f"{chosen.name} ({chosen.year})".strip(),
                subtitle_url=server.subtitle_url,
                mime_type=mime_type,
                dlna_flags=dlna_flags,
                duration=dur_str,
            )
            time.sleep(1.0)
            client.play()
            print(
                f"[DLNA] Playback started on TV! (Total time from search to Play: {time.monotonic() - t_overall:.1f}s)",
                flush=True,
            )

            if args.keep_alive > 0:
                deadline = time.time() + args.keep_alive
                last_state = None
                play_started_at: Optional[float] = None
                seek_done = False
                while time.time() < deadline:
                    try:
                        tinfo = client.get_transport_info()
                        pinfo = client.get_position_info()
                        cur_state = tinfo.get("CurrentTransportState")
                        state = (cur_state, pinfo.get("RelTime"))
                        if state != last_state:
                            print(f"[DLNA] State={tinfo} | Pos={pinfo}", flush=True)
                            last_state = state
                        if cur_state == "PLAYING" and play_started_at is None:
                            play_started_at = time.time()
                        if cur_state == "STOPPED" and play_started_at is not None:
                            print("[DLNA] Playback stopped cleanly.", flush=True)
                            break
                        if (
                            args.test_seek is not None
                            and not seek_done
                            and play_started_at is not None
                            and time.time() - play_started_at >= 5.0
                        ):
                            seek_done = True
                            target = format_dlna_time(args.test_seek)
                            print(f"[SEEK] Sending DLNA Seek(REL_TIME -> {target})...", flush=True)
                            try:
                                client.seek(target)
                                print(f"[SEEK] Seek({target}) accepted by TV!", flush=True)
                            except Exception as seek_exc:
                                print(f"[SEEK] Seek({target}) warning: {seek_exc}", flush=True)
                    except Exception as exc:
                        print(f"[DLNA] Poll warning: {exc}", flush=True)
                    time.sleep(2)
    except FailFastError as exc:
        print(f"ERROR: {exc.reason}", file=sys.stderr)
        return 7
    finally:
        if prepared is not None:
            ts_client.remove_torrent(prepared.info_hash)
            print(f"[P2P] Cleaned up TorrServer RAM cache for {prepared.info_hash[:12]}...", flush=True)
        if sub_tmpdir is not None:
            sub_tmpdir.cleanup()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
