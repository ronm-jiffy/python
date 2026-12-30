"""Unit and integration tests for smart-media Phase 3 (Search, Scorer, Subtitles, P2P Fail-Fast, Proxy)."""

from __future__ import annotations

import json
import sys
import tempfile
import threading
import unittest
import urllib.request
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parent.parent
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

from media_probe import AudioStreamInfo, MediaInfo, VideoStreamInfo, decide_playback
from media_search import build_magnet_uri, parse_runtime_minutes, parse_torrentio_stream
from media_server import MediaServer
from p2p_engine import (
    FailFastError,
    TelemetrySnapshot,
    TorrServerClient,
    evaluate_fail_fast,
    prepare_best_candidate,
    select_video_file,
)
from quality_scorer import TorrentCandidate, parse_media_tags, rank_candidates, score_candidate
from subtitles import (
    SubtitleCandidate,
    decode_hebrew_srt_bytes,
    download_subtitle,
    fix_hebrew_srt_punctuation,
    is_valid_srt,
    shift_srt_timestamps,
)


class TestQualityScorer(unittest.TestCase):
    def test_blocks_dolby_vision_only(self):
        c = TorrentCandidate(
            title="Dune.Part.Two.2024.2160p.WEB-DL.DDP5.1.Atmos.DV.H.265.mkv",
            info_hash="a" * 40,
            size_bytes=20 * 1024 ** 3,
            seeders=120,
            raw_description="Torrentio\n4k DV",
        )
        scored = score_candidate(c, runtime_minutes=166)
        self.assertTrue(scored.blocked)
        self.assertIn("Dolby Vision only", scored.block_reason)

    def test_allows_hybrid_dv_hdr10_plus_with_top_score(self):
        c = TorrentCandidate(
            title="Dune.Part.Two.2024.2160p.UHD.BluRay.HDR10+.DV.HEVC.DDP5.1.Atmos.mkv",
            info_hash="b" * 40,
            size_bytes=28 * 1024 ** 3,
            seeders=80,
            raw_description="Torrentio\n4k DV | HDR10+",
        )
        scored = score_candidate(c, runtime_minutes=166)
        self.assertFalse(scored.blocked)
        self.assertIn("HDR10+", scored.tags.hdr_formats)
        self.assertIn("DV", scored.tags.hdr_formats)
        self.assertFalse(scored.tags.is_dv_only)
        self.assertGreater(scored.score, 100.0)

    def test_blocks_av1_and_cam(self):
        av1 = TorrentCandidate(
            title="Inception.2010.2160p.Bluray.AV1.HDR10.OPUS.5.1.mkv",
            info_hash="c" * 40,
            size_bytes=9 * 1024 ** 3,
            seeders=250,
        )
        cam = TorrentCandidate(
            title="Movie.2026.1080p.HDCAM.x264.mkv",
            info_hash="d" * 40,
            size_bytes=2 * 1024 ** 3,
            seeders=500,
        )
        s_av1 = score_candidate(av1)
        s_cam = score_candidate(cam)
        self.assertTrue(s_av1.blocked)
        self.assertIn("AV1", s_av1.block_reason)
        self.assertTrue(s_cam.blocked)
        self.assertIn("CAM", s_cam.block_reason)

    def test_ranks_4k_hdr10_plus_above_1080p_sdr(self):
        c_4k = TorrentCandidate(
            title="Movie.2024.2160p.WEB-DL.HDR10+.HEVC.DDP5.1.Atmos.mkv",
            info_hash="1" * 40,
            size_bytes=22 * 1024 ** 3,
            seeders=60,
        )
        c_1080 = TorrentCandidate(
            title="Movie.2024.1080p.BluRay.x264.AAC.mkv",
            info_hash="2" * 40,
            size_bytes=4 * 1024 ** 3,
            seeders=90,
        )
        c_dts = TorrentCandidate(
            title="Movie.2024.2160p.BluRay.HDR10.HEVC.DTS-HD.MA.5.1.mkv",
            info_hash="3" * 40,
            size_bytes=24 * 1024 ** 3,
            seeders=55,
        )
        ranked = rank_candidates([c_1080, c_dts, c_4k], runtime_minutes=120)
        self.assertEqual(len(ranked), 3)
        self.assertEqual(ranked[0].candidate.info_hash, "1" * 40)
        self.assertEqual(ranked[1].candidate.info_hash, "3" * 40)
        self.assertTrue(ranked[1].tags.needs_audio_remux)
        self.assertEqual(ranked[2].candidate.info_hash, "2" * 40)

    def test_direct_play_eac3_strongly_beats_audio_remux_dts(self):
        c_direct = TorrentCandidate(
            title="Movie.2026.2160p.UHD.BluRay.HDR10.DDP5.1.x265.mkv",
            info_hash="4" * 40,
            size_bytes=22 * 1024 ** 3,
            seeders=120,
        )
        c_dts = TorrentCandidate(
            title="Movie.2026.2160p.UHD.BluRay.HDR10.DTS-HD.MA.5.1.x265.mkv",
            info_hash="5" * 40,
            size_bytes=24 * 1024 ** 3,
            seeders=150,
        )
        s_dir = score_candidate(c_direct, runtime_minutes=140)
        s_dts = score_candidate(c_dts, runtime_minutes=140)
        self.assertGreaterEqual(s_dir.score - s_dts.score, 15.0)

    def test_prefers_english_audio_track_over_russian_dub_track0(self):
        info = MediaInfo(
            path="http://127.0.0.1:8090/stream/movie.mkv",
            format_name="matroska",
            duration_sec=8888.0,
            size_bytes=70 * 1024 ** 3,
            video=VideoStreamInfo(index=0, codec_name="hevc", width=3840, height=2160, has_hdr10=True),
            audio_streams=[
                AudioStreamInfo(index=1, codec_name="eac3", channels=6, language="rus"),
                AudioStreamInfo(index=2, codec_name="dts", channels=6, language="eng"),
            ],
        )
        decision = decide_playback(info)
        self.assertEqual(decision.mode, "audio_remux")
        self.assertEqual(decision.selected_audio_index, 2)
        self.assertEqual(decision.target_audio_codec, "eac3")

    def test_1080p_uhd_bluray_encode_classified_as_1080p(self):
        tags = parse_media_tags("Interstellar.2014.IMAX.1080p.UHD.BluRay.DD+5.1.HDR.x265.mkv")
        self.assertEqual(tags.resolution, "1080p")

    def test_skips_commentary_and_audio_description_tracks(self):
        info = MediaInfo(
            path="http://127.0.0.1:8090/stream/pitch_perfect.mkv",
            format_name="matroska",
            duration_sec=6722.0,
            size_bytes=17 * 1024 ** 3,
            video=VideoStreamInfo(index=0, codec_name="hevc", width=3840, height=2076, has_hdr10=True),
            audio_streams=[
                AudioStreamInfo(index=1, codec_name="dts", channels=8, language="eng", is_default=True),
                AudioStreamInfo(index=2, codec_name="ac3", channels=2, language="eng", title="Commentary", is_commentary=True),
                AudioStreamInfo(index=3, codec_name="ac3", channels=2, language="eng", title="Commentary", is_commentary=True),
            ],
        )
        decision = decide_playback(info)
        self.assertEqual(decision.mode, "audio_remux")
        self.assertEqual(decision.selected_audio_index, 1)
        self.assertEqual(decision.target_audio_codec, "eac3")
        self.assertEqual(decision.target_audio_channels, 6)
        self.assertEqual(decision.target_audio_bitrate, "640k")

    def test_hybrid_dv_hdr10_remux_strips_dovi_rpu_and_copies_eac3(self):
        from audio_proxy import build_remux_ffmpeg_args

        info = MediaInfo(
            path="http://127.0.0.1:8090/stream/odyssey.mkv",
            format_name="matroska",
            duration_sec=10356.0,
            size_bytes=24 * 1024 ** 3,
            video=VideoStreamInfo(
                index=0,
                codec_name="hevc",
                width=3840,
                height=2160,
                has_dolby_vision=True,
                has_hdr10=True,
            ),
            audio_streams=[
                AudioStreamInfo(index=1, codec_name="dts", channels=6, language="eng", is_default=True),
                AudioStreamInfo(index=2, codec_name="eac3", channels=6, language="eng"),
            ],
        )
        decision = decide_playback(info)
        self.assertEqual(decision.mode, "audio_remux")
        self.assertTrue(decision.strip_dolby_vision)
        self.assertFalse(decision.copy_audio)
        args = build_remux_ffmpeg_args(info.path, decision, output_format="mpegts", output_target="pipe:1")
        self.assertIn("-bsf:v", args)
        self.assertEqual(args[args.index("-bsf:v") + 1], "dovi_rpu=strip=1")
        self.assertEqual(args[args.index("-c:a") + 1], "eac3")
        self.assertIn("-sn", args)


class TestMediaSearchParsing(unittest.TestCase):
    def test_parse_torrentio_stream(self):
        stream = {
            "name": "Torrentio\n4k HDR10+",
            "title": "Inception 2010 2160p UHD BluRay HDR10+ HEVC DDP5.1\n👤 42 💾 18.5 GB ⚙️ 1337x",
            "infoHash": "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
            "fileIdx": 0,
            "behaviorHints": {"filename": "Inception.2010.2160p.UHD.BluRay.HDR10+.HEVC.DDP5.1.mkv"},
        }
        cand = parse_torrentio_stream(stream)
        self.assertIsNotNone(cand)
        assert cand is not None
        self.assertEqual(cand.seeders, 42)
        self.assertEqual(cand.provider, "1337x")
        self.assertEqual(cand.info_hash, "abcdef0123456789abcdef0123456789abcdef01")
        self.assertAlmostEqual(cand.size_bytes / (1024 ** 3), 18.5, places=1)
        self.assertIn("magnet:?xt=urn:btih:abcdef", cand.magnet)

    def test_parse_runtime_and_magnet(self):
        self.assertEqual(parse_runtime_minutes("148 min"), 148.0)
        self.assertEqual(parse_runtime_minutes("", default=110.0), 110.0)
        mag = build_magnet_uri("0" * 40, display_name="Test Movie")
        self.assertIn("xt=urn:btih:" + "0" * 40, mag)
        self.assertIn("tr=", mag)


class TestSubtitles(unittest.TestCase):
    def test_decode_utf8_and_cp1255_hebrew_srt(self):
        srt = "1\n00:00:01,000 --> 00:00:04,000\nשלום עולם!\n"
        self.assertTrue(is_valid_srt(decode_hebrew_srt_bytes(srt.encode("utf-8-sig"))))
        decoded_cp1255 = decode_hebrew_srt_bytes(srt.encode("cp1255"))
        self.assertIn("שלום עולם!", decoded_cp1255)

    def test_download_subtitle_from_mock_server(self):
        srt_content = "1\r\n00:00:02,000 --> 00:00:05,000\r\nבדיקת כתוביות בעברית\r\n"

        class SubHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_GET(self):
                data = srt_content.encode("cp1255")
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        httpd = HTTPServer(("127.0.0.1", 0), SubHandler)
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cand = SubtitleCandidate(
                    sub_id="123",
                    lang="heb",
                    url=f"http://127.0.0.1:{httpd.server_address[1]}/sub.srt",
                )
                out = download_subtitle(cand, Path(tmp), filename_stem="tt1375666")
                self.assertTrue(out.is_file())
                text = out.read_text(encoding="utf-8")
                self.assertIn("בדיקת כתוביות בעברית", text)
                self.assertNotIn("\r", text)
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_fix_hebrew_srt_punctuation_unflips_legacy_israeli_subs(self):
        flipped = (
            "1\n00:00:01,000 --> 00:00:03,000\n<i>...זהו זמן של קסם</i>\n\n"
            "2\n00:00:04,000 --> 00:00:06,000\n.תחבולה לחורבן טרויה\n\n"
            "3\n00:00:07,000 --> 00:00:09,000\n!ולשרוף אותה עד היסוד\n\n"
            "4\n00:00:10,000 --> 00:00:12,000\n?מה זה אומר -\n"
        )
        fixed = fix_hebrew_srt_punctuation(flipped)
        self.assertIn("<i>זהו זמן של קסם...</i>", fixed)
        self.assertIn("תחבולה לחורבן טרויה.", fixed)
        self.assertIn("ולשרוף אותה עד היסוד!", fixed)
        self.assertIn("- מה זה אומר?", fixed)

    def test_fix_hebrew_srt_punctuation_leaves_logical_subs_untouched(self):
        logical = (
            "1\n00:00:01,000 --> 00:00:03,000\nשלום עולם!\n\n"
            "2\n00:00:04,000 --> 00:00:06,000\nמה קורה?\n\n"
            "3\n00:00:07,000 --> 00:00:09,000\nזהו סוף המשפט.\n"
        )
        self.assertEqual(fix_hebrew_srt_punctuation(logical), logical)

    def test_shift_srt_timestamps_for_resume_sync(self):
        srt = (
            "1\n00:00:10,000 --> 00:00:15,000\nכתובית ישנה\n\n"
            "2\n00:04:18,000 --> 00:04:23,500\nחופפת להמשך\n\n"
            "3\n00:04:25,250 --> 00:04:30,750\nבדיוק אחרי ההמשך!\n"
        )
        shifted = shift_srt_timestamps(srt, offset_sec=260.0)  # 00:04:20
        self.assertNotIn("כתובית ישנה", shifted)
        self.assertIn("00:00:00,000 --> 00:00:03,500", shifted)
        self.assertIn("00:00:05,250 --> 00:00:10,750", shifted)
        self.assertIn("בדיוק אחרי ההמשך!", shifted)


class TestP2PFailFastAndProxy(unittest.TestCase):
    def test_select_video_file(self):
        files = [
            {"id": 1, "path": "Movie/sample.mkv", "length": 40 * 1024 ** 2},
            {"id": 2, "path": "Movie/Inception.2010.2160p.mkv", "length": 18 * 1024 ** 3},
            {"id": 3, "path": "Movie/ReadMe.txt", "length": 1024},
        ]
        sel = select_video_file(files)
        self.assertEqual(sel, (2, "Inception.2010.2160p.mkv", 18 * 1024 ** 3))
        sel_idx = select_video_file(files, preferred_file_idx=1)
        self.assertEqual(sel_idx[0], 2)

    def test_evaluate_fail_fast_dead_and_slow(self):
        # 1. No metadata after 10s -> Fail-Fast
        snap_dead = TelemetrySnapshot(info_hash="0" * 40, title="dead", file_size_bytes=0)
        self.assertIsNotNone(evaluate_fail_fast(10.5, snap_dead, fail_fast_timeout_sec=12.0))

        # 2. Slow download (4 Mbps) vs required bitrate (20 Mbps) at 12.5s -> Fail-Fast
        snap_slow = TelemetrySnapshot(
            info_hash="1" * 40,
            title="slow",
            file_size_bytes=18 * 1024 ** 3,
            active_peers=3,
            download_speed_bps=500_000,  # 4 Mbps
            required_bitrate_bps=2_500_000,  # 20 Mbps
            preloaded_bytes=5 * 1024 ** 2,
            target_prebuffer_bytes=25 * 1024 ** 2,
        )
        reason = evaluate_fail_fast(12.5, snap_slow, fail_fast_timeout_sec=12.0)
        self.assertIsNotNone(reason)
        assert reason is not None
        self.assertIn("below required", reason)

        # 3. Warming torrent (>=50% pre-buffered) gets grace window (+6s) instead of premature cut
        snap_warming = TelemetrySnapshot(
            info_hash="2" * 40,
            title="warming",
            file_size_bytes=80 * 1024 ** 3,
            active_peers=4,
            download_speed_bps=1_500_000,
            required_bitrate_bps=8_000_000,
            preloaded_bytes=12 * 1024 ** 2,
            target_prebuffer_bytes=15 * 1024 ** 2,
        )
        self.assertIsNone(evaluate_fail_fast(17.0, snap_warming, fail_fast_timeout_sec=16.0))

        # 4. Healthy fast download (40 Mbps vs 20 Mbps) -> OK
        snap_fast = TelemetrySnapshot(
            info_hash="3" * 40,
            title="fast",
            file_size_bytes=18 * 1024 ** 3,
            active_peers=25,
            download_speed_bps=5_000_000,  # 40 Mbps
            required_bitrate_bps=2_500_000,
            preloaded_bytes=15 * 1024 ** 2,
            target_prebuffer_bytes=25 * 1024 ** 2,
        )
        self.assertIsNone(evaluate_fail_fast(17.0, snap_fast, fail_fast_timeout_sec=16.0))

    def test_fail_fast_auto_fallback_against_mock_torrserver(self):
        dead_hash = "0" * 40
        good_hash = "9" * 40
        removed = []

        class MockTorrServer(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b"MatriX.mock")

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                action = body.get("action")
                if action == "add":
                    link = body.get("link", "")
                    h = good_hash if good_hash in link else dead_hash
                    resp = {"hash": h, "stat": 1, "stat_string": "Torrent added"}
                elif action == "get":
                    h = body.get("hash")
                    if h == dead_hash:
                        resp = {
                            "hash": dead_hash,
                            "stat": 1,
                            "stat_string": "Getting info",
                            "active_peers": 0,
                            "total_peers": 0,
                            "download_speed": 0,
                            "preloaded_bytes": 0,
                            "file_stats": [],
                        }
                    else:
                        resp = {
                            "hash": good_hash,
                            "stat": 3,
                            "stat_string": "Torrent working",
                            "active_peers": 18,
                            "connected_seeders": 12,
                            "total_peers": 40,
                            "download_speed": 10_000_000,
                            "preloaded_bytes": 30 * 1024 ** 2,
                            "preload_size": 30 * 1024 ** 2,
                            "torrent_size": 5 * 1024 ** 3,
                            "file_stats": [{"id": 1, "path": "GoodMovie.2160p.mkv", "length": 5 * 1024 ** 3}],
                        }
                elif action in ("drop", "rem"):
                    if action == "rem":
                        removed.append(body.get("hash"))
                    resp = {"ok": True}
                else:
                    resp = {}
                payload = json.dumps(resp).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        httpd = HTTPServer(("127.0.0.1", 0), MockTorrServer)
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        try:
            client = TorrServerClient(f"http://127.0.0.1:{httpd.server_address[1]}")
            c_dead = score_candidate(
                TorrentCandidate(title="Dead.2160p.HDR10.mkv", info_hash=dead_hash, seeders=1),
                require_seeders=False,
            )
            c_good = score_candidate(
                TorrentCandidate(title="Good.2160p.HDR10.mkv", info_hash=good_hash, seeders=50),
                require_seeders=False,
            )
            failed_attempts = []
            prepared = prepare_best_candidate(
                [c_dead, c_good],
                client=client,
                prebuffer_mb=20.0,
                fail_fast_timeout_sec=0.4,
                metadata_timeout_sec=0.3,
                on_candidate_failed=lambda i, sc, err: failed_attempts.append((i, sc.candidate.info_hash, err.reason)),
            )
            self.assertEqual(len(failed_attempts), 1)
            self.assertEqual(failed_attempts[0][1], dead_hash)
            self.assertIn(dead_hash, removed)
            self.assertEqual(prepared.info_hash, good_hash)
            self.assertEqual(prepared.file_name, "GoodMovie.2160p.mkv")

            # Parallel 3-way race: good_hash wins immediately and dead_hash is removed!
            from p2p_engine import race_candidate_wave

            removed.clear()
            c_dead2 = score_candidate(
                TorrentCandidate(title="Dead2.2160p.HDR10.mkv", info_hash="5" * 40, seeders=1),
                require_seeders=False,
            )
            wave_updates = []
            winner = race_candidate_wave(
                [c_dead, c_dead2, c_good],
                client=client,
                prebuffer_mb=20.0,
                wave_timeout_sec=1.0,
                poll_interval_sec=0.05,
                on_wave_telemetry=lambda items: wave_updates.append(items),
                rank_offset=3,
            )
            self.assertEqual(winner.info_hash, good_hash)
            self.assertIn(dead_hash, removed)
            self.assertNotIn(good_hash, removed)
            self.assertGreaterEqual(len(wave_updates), 2)
            last_wave = wave_updates[-1]
            self.assertEqual(len(last_wave), 3)
            self.assertEqual([w["rank"] for w in last_wave], [4, 5, 6])
            win_entry = [w for w in last_wave if w["info_hash"] == good_hash][0]
            self.assertTrue(win_entry["is_winner"])
            self.assertEqual(win_entry["phase"], "ready")
            self.assertEqual(win_entry["hash_short"], good_hash[:8])
            losers = [w for w in last_wave if w["info_hash"] != good_hash]
            self.assertTrue(all(l["phase"] == "dropped" and not l["is_winner"] for l in losers))
        finally:
            httpd.shutdown()
            httpd.server_close()

    def test_media_server_upstream_proxy_with_range_and_subtitles(self):
        payload = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"

        class UpstreamHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                pass

            def do_GET(self):
                rng = self.headers.get("Range")
                if rng == "bytes=10-15":
                    chunk = payload[10:16]
                    self.send_response(HTTPStatus.PARTIAL_CONTENT)
                    self.send_header("Content-Range", f"bytes 10-15/{len(payload)}")
                    self.send_header("Content-Length", str(len(chunk)))
                    self.send_header("Content-Type", "application/octet-stream")
                    self.end_headers()
                    self.wfile.write(chunk)
                else:
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Length", str(len(payload)))
                    self.send_header("Content-Type", "application/octet-stream")
                    self.end_headers()
                    self.wfile.write(payload)

        upstream = HTTPServer(("127.0.0.1", 0), UpstreamHandler)
        t = threading.Thread(target=upstream.serve_forever, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                srt = Path(tmp) / "he.srt"
                srt.write_text("1\n00:00:01,000 --> 00:00:03,000\nכתוביות\n", encoding="utf-8")
                up_url = f"http://127.0.0.1:{upstream.server_address[1]}/stream/movie.mkv?link=abc&index=1&play"
                with MediaServer(
                    upstream_video_url=up_url,
                    upstream_video_name="movie.mkv",
                    subtitle_path=srt,
                    host="127.0.0.1",
                    port=0,
                ) as srv:
                    req = urllib.request.Request(srv.video_url, headers={"Range": "bytes=10-15"})
                    with urllib.request.urlopen(req) as resp:
                        self.assertEqual(resp.status, 206)
                        self.assertEqual(resp.headers.get("Content-Type"), "video/x-matroska")
                        self.assertEqual(resp.headers.get("CaptionInfo.sec"), srv.subtitle_url)
                        self.assertEqual(resp.read(), b"ABCDEF")
        finally:
            upstream.shutdown()
            upstream.server_close()


if __name__ == "__main__":
    unittest.main()
