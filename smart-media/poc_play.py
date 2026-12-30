"""CLI entry point for smart-media Phase 1 & Phase 2 POC.

Phase 1: Direct Play (Passthrough) + Hebrew .srt over DLNA.
Phase 2: Automatic ffprobe codec detection + Audio-Only Remux (DTS/TrueHD -> E-AC3 640k)
         with zero video transcoding and Seeking support (HLS or DLNA TimeSeekRange MPEG-TS).
"""

from __future__ import annotations

import argparse
import sys
import time
from pathlib import Path

from audio_proxy import HLSRemuxSession, format_dlna_time
from dlna_client import DLNAClient, discover_ssdp, fetch_control_url
from media_probe import PlaybackDecision, decide_playback, probe_media
from media_server import MediaServer, guess_mime_type
from tv_control import get_tv_info, wake_on_lan


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="smart-media Phase 1/2 Direct Play & Smart Audio Proxy POC")
    parser.add_argument("--video", required=True, help="Path to local video file (e.g., 4K HDR10 MKV)")
    parser.add_argument("--srt", help="Path to Hebrew .srt subtitle file")
    parser.add_argument("--tv-ip", help="TV IP address (for Samsung API check)")
    parser.add_argument("--wake-mac", help="Optional TV MAC address to send Wake-on-LAN before playing")
    parser.add_argument("--control-url", help="Direct AVTransport controlURL (skips SSDP)")
    parser.add_argument("--advertised-host", help="LAN IP of this server reachable by the TV")
    parser.add_argument("--port", type=int, default=8765, help="HTTP server port")
    parser.add_argument(
        "--audio-mode",
        choices=("auto", "passthrough", "hls", "timeseek_ts"),
        default="auto",
        help="Audio delivery mode: auto uses ffprobe (default: auto)",
    )
    parser.add_argument(
        "--remux-transport",
        choices=("timeseek_ts", "hls"),
        default="timeseek_ts",
        help="Remux transport when auto mode triggers audio_remux (default: timeseek_ts)",
    )
    parser.add_argument("--keep-alive", type=int, default=0, help="Seconds to keep server running after Play")
    parser.add_argument(
        "--test-seek",
        type=float,
        default=None,
        help="Optional seek target in seconds to test DLNA Seek after playback starts",
    )
    parser.add_argument("--verbose", action="store_true", help="Log incoming HTTP requests from the TV")
    args = parser.parse_args(argv)

    video_path = Path(args.video)
    if not video_path.is_file():
        print(f"ERROR: Video file not found: {video_path}", file=sys.stderr)
        return 1

    srt_path = Path(args.srt) if args.srt else None
    if srt_path and not srt_path.is_file():
        print(f"ERROR: Subtitle file not found: {srt_path}", file=sys.stderr)
        return 1

    # Phase 2: Probe media & decide Passthrough vs Audio-Only Remux
    duration_sec = 0.0
    decision = PlaybackDecision(mode="passthrough", reason="Forced passthrough mode.")
    if args.audio_mode != "passthrough":
        try:
            media_info = probe_media(video_path)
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
            print(
                f"[PROBE] duration={duration_sec:.1f}s | video={vid_desc} | audio=[{aud_desc}]",
                flush=True,
            )
            if decision.dolby_vision_warning:
                print("[PROBE] WARNING: Dolby Vision without HDR10 fallback detected!", flush=True)
            print(f"[DECISION] mode={decision.mode} | {decision.reason}", flush=True)
        except FileNotFoundError:
            print("[PROBE] ffprobe not found; falling back to direct passthrough.", flush=True)
            if args.audio_mode in ("hls", "timeseek_ts"):
                decision = PlaybackDecision(
                    mode="audio_remux",
                    reason=f"Forced {args.audio_mode} mode without ffprobe.",
                    target_audio_codec="eac3",
                )

    effective_transport = "passthrough"
    if args.audio_mode in ("hls", "timeseek_ts"):
        effective_transport = args.audio_mode
        decision.mode = "audio_remux"
    elif args.audio_mode == "auto" and decision.mode == "audio_remux":
        effective_transport = args.remux_transport

    if args.wake_mac:
        print(f"[WoL] Sending magic packet to {args.wake_mac}...", flush=True)
        wake_on_lan(args.wake_mac, tv_ip=args.tv_ip)
        if args.tv_ip:
            wait_deadline = time.time() + 18.0
            while time.time() < wait_deadline:
                try:
                    get_tv_info(args.tv_ip, timeout=2.0)
                    time.sleep(2.0)
                    break
                except Exception:
                    time.sleep(1.0)
        else:
            time.sleep(8)

    if args.tv_ip:
        try:
            info = get_tv_info(args.tv_ip)
            print(f"[TV] {info.name} | model={info.model_name} | OS={info.os_name} | MAC={info.wifi_mac}", flush=True)
        except Exception as exc:
            print(f"[TV] Warning: could not query API v2 on {args.tv_ip}: {exc}", flush=True)

    control_url = args.control_url
    if not control_url:
        print("[SSDP] Discovering UPnP AVTransport devices...", flush=True)
        devices = discover_ssdp()
        if not devices:
            print("ERROR: No AVTransport devices discovered via SSDP.", file=sys.stderr)
            return 2
        for dev in devices:
            print(f"[SSDP] Found: {dev.location} ({dev.server})", flush=True)
            if args.tv_ip and args.tv_ip not in dev.location:
                continue
            found = fetch_control_url(dev.location)
            if found:
                control_url = found
                break
        if not control_url:
            print("ERROR: Could not locate AVTransport controlURL.", file=sys.stderr)
            return 3

    hls_session: HLSRemuxSession | None = None
    try:
        if effective_transport == "hls":
            print("[REMUX] Starting FFmpeg HLS Audio-Only Remux (-c:v copy -c:a eac3)...", flush=True)
            hls_session = HLSRemuxSession(source_path=video_path, decision=decision)
            hls_session.start(wait_ready_sec=15.0)
            print(f"[REMUX] HLS playlist ready: {hls_session.playlist_path}", flush=True)

        print(f"[DLNA] Using controlURL: {control_url} | transport={effective_transport}", flush=True)
        with MediaServer(
            video_path=video_path,
            subtitle_path=srt_path,
            port=args.port,
            advertised_host=args.advertised_host,
            verbose=args.verbose,
            hls_dir=hls_session.work_dir if hls_session else None,
            timeseek_decision=decision if effective_transport == "timeseek_ts" else None,
            duration_sec=duration_sec,
        ) as server:
            if effective_transport == "hls":
                stream_url = server.hls_url
                mime_type = "application/vnd.apple.mpegurl"
                dlna_flags = "*"
            elif effective_transport == "timeseek_ts":
                stream_url = server.timeseek_url
                mime_type = "video/mp2t"
                dlna_flags = "DLNA.ORG_OP=10;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000"
            else:
                stream_url = server.video_url
                mime_type = guess_mime_type(video_path)
                dlna_flags = "*"

            duration_str = format_dlna_time(duration_sec) if duration_sec > 0 else None
            print(f"[HTTP] Stream URL: {stream_url} ({mime_type})", flush=True)
            if server.subtitle_url:
                print(f"[HTTP] Subtitle URL: {server.subtitle_url}", flush=True)

            client = DLNAClient(control_url)
            try:
                client.stop()
            except Exception:
                pass
            client.set_av_transport_uri(
                uri=stream_url,
                title=video_path.stem,
                subtitle_url=server.subtitle_url,
                mime_type=mime_type,
                dlna_flags=dlna_flags,
                duration=duration_str,
            )
            time.sleep(1.0)
            client.play()
            print("[DLNA] Stop + SetAVTransportURI + Play sent successfully.", flush=True)

            if args.keep_alive > 0:
                print(f"[HTTP] Keeping server alive for {args.keep_alive}s and polling transport state...", flush=True)
                deadline = time.time() + args.keep_alive
                last_state = None
                seek_done = False
                play_started_at: float | None = None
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
                            print("[DLNA] Playback finished cleanly (STOPPED).", flush=True)
                            break
                        if (
                            args.test_seek is not None
                            and not seek_done
                            and play_started_at is not None
                            and time.time() - play_started_at >= 4.0
                        ):
                            target = format_dlna_time(args.test_seek)
                            print(f"[SEEK] Sending DLNA Seek(REL_TIME -> {target})...", flush=True)
                            try:
                                client.seek(target)
                                print(f"[SEEK] Seek({target}) accepted by TV!", flush=True)
                            except Exception as seek_exc:
                                print(f"[SEEK] Seek({target}) failed: {seek_exc}", flush=True)
                            seek_done = True
                    except Exception as exc:
                        print(f"[DLNA] Poll warning: {exc}", flush=True)
                    time.sleep(2)
    finally:
        if hls_session is not None:
            hls_session.stop()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
