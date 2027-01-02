"""Regression tests for long-run local playback resilience and Continue Watching resume preservation.

Covers:
1. HistoryStore preserve_further_progress guard (never clobber 2:16:24 with 16s; still allow rewatch).
2. PlaybackManager auto-resume when resume_from_sec is omitted (e.g. Downloads play button).
3. PlaybackManager play_confirmed never overwrites existing in-progress position with 16.0s.
4. PlaybackManager exact crash-position preservation + automatic seamless recovery on local ERROR_OCCURRED.
5. MediaServer HTTP hardening (ETag, Last-Modified, daemon_threads, clean mid-stream disconnect).
6. FastAPI /api/downloads saved_progress enrichment and /api/play Optional resume_from_sec / from_start.
"""

from __future__ import annotations

import socket
import sys
import tempfile
import threading
import time
import types
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import MagicMock, patch

PROJECT_DIR = Path(__file__).resolve().parent.parent
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

from config import Config
from download_manager import DownloadManager
from history_store import HistoryStore
from local_media import LocalMediaIndex
from media_probe import AudioStreamInfo, MediaInfo, PlaybackDecision, VideoStreamInfo
from media_server import MediaServer
from playback_manager import PlaybackManager


class TestResumePreservation(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.store = HistoryStore(Path(self.tmpdir.name) / "test.db")
        self.cfg = Config(tv_ip="10.0.1.197", advertised_host="127.0.0.1", server_port=0)

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_preserve_further_progress_blocks_clobber_but_allows_rewatch(self):
        # 1. Movie watched to 2:16:24 (8184s / 10355s)
        self.store.upsert_progress(
            imdb_id="tt33764258",
            title="The Odyssey",
            media_type="movie",
            position_sec=8184.0,
            duration_sec=10355.7,
            source="local",
        )

        # 2. Accidental 16s write with preserve_further_progress=True MUST keep 8184.0s!
        self.store.upsert_progress(
            imdb_id="tt33764258",
            title="The Odyssey",
            media_type="movie",
            position_sec=16.0,
            duration_sec=10355.7,
            source="local",
            preserve_further_progress=True,
        )
        saved = self.store.get_item_progress("tt33764258", "movie")
        self.assertIsNotNone(saved)
        assert saved is not None
        self.assertEqual(saved["position_sec"], 8184.0)
        self.assertFalse(saved["completed"])

        # 3. Manual seek backward (preserve_further_progress=False) DOES update position
        self.store.upsert_progress(
            imdb_id="tt33764258",
            title="The Odyssey",
            media_type="movie",
            position_sec=1200.0,
            duration_sec=10355.7,
            source="local",
            preserve_further_progress=False,
        )
        saved2 = self.store.get_item_progress("tt33764258", "movie")
        self.assertEqual(saved2["position_sec"], 1200.0)

        # 4. Rewatch of a previously COMPLETED movie still resets to 16.0s even with preserve_further_progress=True
        self.store.upsert_progress(
            imdb_id="tt1375666",
            title="Inception",
            media_type="movie",
            position_sec=8800.0,
            duration_sec=8880.0,
            completed=True,
            times_watched=1,
            source="local",
        )
        self.store.upsert_progress(
            imdb_id="tt1375666",
            title="Inception",
            media_type="movie",
            position_sec=16.0,
            duration_sec=8880.0,
            source="local",
            preserve_further_progress=True,
        )
        rewatch = self.store.get_item_progress("tt1375666", "movie")
        self.assertFalse(rewatch["completed"])
        self.assertTrue(rewatch["is_rewatch"])
        self.assertEqual(rewatch["position_sec"], 16.0)

    def test_start_playback_auto_resumes_when_omitted_and_respects_from_start(self):
        dummy_mkv = Path(self.tmpdir.name) / "odyssey.mkv"
        dummy_mkv.write_bytes(b"0" * 4096)

        self.store.upsert_progress(
            imdb_id="tt33764258",
            title="The Odyssey",
            media_type="movie",
            position_sec=8184.0,
            duration_sec=10355.7,
            source="local",
        )

        pm = PlaybackManager(config=self.cfg, history_store=self.store)
        captured = {}

        def fake_run_session(**kwargs):
            captured.update(kwargs)

        with patch.object(pm, "_run_session", side_effect=fake_run_session):
            # Case A: resume_from_sec omitted (Downloads button) -> auto-resumes from 8184.0!
            pm.start_playback(
                title="The Odyssey",
                imdb_id="tt33764258",
                candidates=[],
                direct_local_file=str(dummy_mkv),
            )
            pm._worker_thread.join(timeout=2.0)
            self.assertEqual(captured["resume_from_sec"], 8184.0)
            self.assertFalse(pm._can_rewind_saved_progress(16.0))

            # Case B: from_start=True (explicit "Watch from Start" button) -> starts at 0.0 and allows resetting credits pos
            captured.clear()
            pm.start_playback(
                title="The Odyssey",
                imdb_id="tt33764258",
                candidates=[],
                from_start=True,
                direct_local_file=str(dummy_mkv),
            )
            pm._worker_thread.join(timeout=2.0)
            self.assertEqual(captured["resume_from_sec"], 0.0)
            self.assertTrue(pm._can_rewind_saved_progress(16.0))
            self.assertTrue(pm._can_rewind_saved_progress(60.0))

    def test_explicit_from_start_and_remote_seek_zero_reset_credits_position(self):
        """When a movie stopped in the credits (e.g. 2:35:00), clicking 'Watch from Start' resets saved position."""
        self.store.upsert_progress(
            imdb_id="tt33764258",
            title="The Odyssey",
            media_type="movie",
            position_sec=9300.0,
            duration_sec=10355.7,
            source="local",
        )

        pm = PlaybackManager(config=self.cfg, history_store=self.store)
        mock_dlna = MagicMock()
        pm._dlna_client = mock_dlna
        pm._state.update(
            {
                "imdb_id": "tt33764258",
                "title": "The Odyssey",
                "media_type": "movie",
                "playback": {
                    **pm._state["playback"],
                    "rel_time_sec": 9300.0,
                    "duration_sec": 10355.7,
                },
            }
        )

        pm.remote_seek(seconds=0)
        mock_dlna.seek.assert_called_once_with("0:00:00")
        saved = self.store.get_item_progress("tt33764258", "movie")
        self.assertIsNotNone(saved)
        assert saved is not None
        self.assertEqual(saved["position_sec"], 0.0)
        self.assertFalse(saved["completed"])

    def test_local_playback_auto_recovers_on_tv_error_and_preserves_exact_crash_position(self):
        dummy_mkv = Path(self.tmpdir.name) / "The Odyssey (2026) [tt33764258].mkv"
        dummy_mkv.write_bytes(b"0" * 65536)

        # Pre-seed older progress at 2:16:10 (8170s)
        self.store.upsert_progress(
            imdb_id="tt33764258",
            title="The Odyssey",
            media_type="movie",
            position_sec=8170.0,
            duration_sec=10355.7,
            source="local",
        )

        pm = PlaybackManager(config=self.cfg, history_store=self.store)

        fake_info = MediaInfo(
            path=str(dummy_mkv),
            format_name="matroska",
            duration_sec=10355.721,
            size_bytes=65536,
            video=VideoStreamInfo(index=0, codec_name="hevc", width=3840, height=2160, pix_fmt="yuv420p10le", has_hdr10=True),
            audio_streams=[AudioStreamInfo(index=1, codec_name="eac3", channels=6, language="eng")],
        )
        fake_decision = PlaybackDecision(mode="passthrough", reason="Native E-AC3")

        # Simulate TV sequence:
        # 1. PLAYING at 0:00:00.114 (initial start -> triggers resume seek & play_confirmed)
        # 2. PLAYING at 2:16:20 (playing normally)
        # 3. STOPPED / ERROR_OCCURRED at 2:16:24.931 -> MUST save 8184.9s AND auto-recover to 2:16:21!
        # 4. Inside _recover_local_playback: get_transport_info returns PLAYING
        # 5. Next poll: PLAYING at 2:16:22 (recovered!), then clean user STOPPED / OK at 2:16:30
        poll_steps = [
            ({"CurrentTransportState": "PLAYING", "CurrentTransportStatus": "OK"}, {"RelTime": "0:00:00.114", "TrackDuration": "2:52:35"}),
            ({"CurrentTransportState": "PLAYING", "CurrentTransportStatus": "OK"}, {"RelTime": "2:16:20.000", "TrackDuration": "2:52:35"}),
            ({"CurrentTransportState": "STOPPED", "CurrentTransportStatus": "ERROR_OCCURRED"}, {"RelTime": "2:16:24.931", "TrackDuration": "2:52:35"}),
            ({"CurrentTransportState": "PLAYING", "CurrentTransportStatus": "OK"}, {"RelTime": "2:16:22.000", "TrackDuration": "2:52:35"}),
            ({"CurrentTransportState": "STOPPED", "CurrentTransportStatus": "OK"}, {"RelTime": "2:16:30.000", "TrackDuration": "2:52:35"}),
        ]
        step_idx = {"i": 0}
        seeks = []
        set_uris = []

        class FakeDLNA:
            def __init__(self, control_url):
                self.control_url = control_url

            def stop(self):
                return ""

            def set_av_transport_uri(self, **kwargs):
                set_uris.append(kwargs)
                return ""

            def play(self):
                return ""

            def seek(self, target):
                seeks.append(target)
                return ""

            def get_transport_info(self):
                idx = min(step_idx["i"], len(poll_steps) - 1)
                return poll_steps[idx][0]

            def get_position_info(self):
                idx = min(step_idx["i"], len(poll_steps) - 1)
                res = poll_steps[idx][1]
                step_idx["i"] += 1
                return res

        with patch("playback_manager.probe_media", return_value=fake_info), \
             patch("playback_manager.decide_playback", return_value=fake_decision), \
             patch("playback_manager.DLNAClient", FakeDLNA), \
             patch.object(pm, "_is_tv_awake", return_value=True), \
             patch("playback_manager.time.sleep", return_value=None):
            pm.start_playback(
                title="The Odyssey",
                imdb_id="tt33764258",
                candidates=[],
                subtitle_mode="none",
                direct_local_file=str(dummy_mkv),
            )
            pm._worker_thread.join(timeout=5.0)

        # Must have called SetAVTransportURI TWICE: initial cast + auto-recovery!
        self.assertEqual(len(set_uris), 2)
        # Seeks: initial auto-resume to 2:16:10, then auto-recovery to 2:16:21 (8184.9 - 3.0 = 8181.9 -> 2:16:22 or 2:16:21)
        self.assertGreaterEqual(len(seeks), 2)
        self.assertEqual(seeks[0], "2:16:10")
        self.assertIn(seeks[1], ("2:16:21", "2:16:22"))

        # Final saved progress MUST be 2:16:30 (8190.0s), NEVER overwritten to 16.0s!
        saved = self.store.get_item_progress("tt33764258", "movie")
        self.assertIsNotNone(saved)
        assert saved is not None
        self.assertGreaterEqual(saved["position_sec"], 8184.0)

        # Session ended cleanly as stopped (NOT error!), proving auto-recovery succeeded!
        st = pm.get_state()
        self.assertEqual(st["status"], "stopped")
        self.assertEqual(st["error"], "")

    def test_play_confirmed_at_zero_does_not_clobber_saved_progress(self):
        """Reproduces the exact 00:25:31 bug: starting at 0:00:00.114 then pausing MUST NOT wipe 2:16:24 to 16s."""
        dummy_mkv = Path(self.tmpdir.name) / "odyssey.mkv"
        dummy_mkv.write_bytes(b"0" * 65536)

        self.store.upsert_progress(
            imdb_id="tt33764258",
            title="The Odyssey",
            media_type="movie",
            position_sec=8184.0,
            duration_sec=10355.7,
            source="local",
        )

        pm = PlaybackManager(config=self.cfg, history_store=self.store)
        fake_info = MediaInfo(
            path=str(dummy_mkv),
            format_name="matroska",
            duration_sec=10355.721,
            size_bytes=65536,
            video=VideoStreamInfo(index=0, codec_name="hevc", width=3840, height=2160, pix_fmt="yuv420p10le", has_hdr10=True),
            audio_streams=[AudioStreamInfo(index=1, codec_name="eac3", channels=6, language="eng")],
        )
        fake_decision = PlaybackDecision(mode="passthrough", reason="Native E-AC3")

        poll_steps = [
            ({"CurrentTransportState": "PLAYING", "CurrentTransportStatus": "OK"}, {"RelTime": "0:00:00.114", "TrackDuration": "2:52:35"}),
            ({"CurrentTransportState": "PAUSED_PLAYBACK", "CurrentTransportStatus": "OK"}, {"RelTime": "0:00:00.114", "TrackDuration": "2:52:35"}),
            ({"CurrentTransportState": "STOPPED", "CurrentTransportStatus": "OK"}, {"RelTime": "0:00:00.114", "TrackDuration": "2:52:35"}),
        ]
        step_idx = {"i": 0}

        class FakeDLNA:
            def __init__(self, control_url): pass
            def stop(self): return ""
            def set_av_transport_uri(self, **kwargs): return ""
            def play(self): return ""
            def seek(self, target): return ""
            def get_transport_info(self):
                return poll_steps[min(step_idx["i"], len(poll_steps) - 1)][0]
            def get_position_info(self):
                res = poll_steps[min(step_idx["i"], len(poll_steps) - 1)][1]
                step_idx["i"] += 1
                return res

        with patch("playback_manager.probe_media", return_value=fake_info), \
             patch("playback_manager.decide_playback", return_value=fake_decision), \
             patch("playback_manager.DLNAClient", FakeDLNA), \
             patch.object(pm, "_is_tv_awake", return_value=True), \
             patch("playback_manager.time.sleep", return_value=None):
            # Explicitly pass resume_from_sec=0.0 (simulating an old client or accidental start-from-0)
            pm.start_playback(
                title="The Odyssey",
                imdb_id="tt33764258",
                candidates=[],
                subtitle_mode="none",
                resume_from_sec=0.0,
                direct_local_file=str(dummy_mkv),
            )
            pm._worker_thread.join(timeout=5.0)

        saved = self.store.get_item_progress("tt33764258", "movie")
        self.assertIsNotNone(saved)
        assert saved is not None
        self.assertEqual(saved["position_sec"], 8184.0)


class TestMediaServerResilience(unittest.TestCase):
    def test_headers_and_daemon_threads_and_abrupt_disconnect(self):
        with tempfile.TemporaryDirectory() as tmp:
            vid = Path(tmp) / "movie.mkv"
            vid.write_bytes(b"A" * (1024 * 1024))  # 1 MB

            with MediaServer(video_path=vid, host="127.0.0.1", port=0) as srv:
                self.assertTrue(srv._httpd.daemon_threads)
                self.assertGreaterEqual(srv._httpd.request_queue_size, 32)

                req = urllib.request.Request(srv.video_url, headers={"Range": "bytes=0-1023"})
                with urllib.request.urlopen(req, timeout=5.0) as resp:
                    self.assertEqual(resp.status, 206)
                    self.assertTrue(resp.headers.get("ETag"))
                    self.assertTrue(resp.headers.get("Last-Modified"))
                    self.assertEqual(resp.headers.get("Accept-Ranges"), "bytes")
                    self.assertEqual(len(resp.read()), 1024)

                # Abruptly drop socket mid-stream -> server must remain healthy
                s = socket.create_connection(("127.0.0.1", srv.bound_port), timeout=5.0)
                s.sendall(f"GET /video/movie.mkv HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n".encode("ascii"))
                s.recv(128)
                s.close()

                # Follow-up request succeeds cleanly
                req2 = urllib.request.Request(srv.video_url, headers={"Range": "bytes=100-199"})
                with urllib.request.urlopen(req2, timeout=5.0) as resp2:
                    self.assertEqual(resp2.status, 206)
                    self.assertEqual(len(resp2.read()), 100)


try:
    from fastapi.testclient import TestClient  # type: ignore
    HAS_TESTCLIENT = True
except Exception:
    HAS_TESTCLIENT = False


@unittest.skipUnless(HAS_TESTCLIENT, "FastAPI TestClient not available")
class TestApiResumeAndDownloads(unittest.TestCase):
    def setUp(self):
        from web_app import create_app

        self.tmpdir = tempfile.TemporaryDirectory()
        self.store = HistoryStore(Path(self.tmpdir.name) / "test.db")
        self.cfg = Config(tv_ip="10.0.1.197", advertised_host="127.0.0.1")
        self.lm = LocalMediaIndex(history_store=self.store)
        self.pm = PlaybackManager(config=self.cfg, history_store=self.store, local_media=self.lm)
        self.dm = DownloadManager(config=self.cfg, history_store=self.store, local_media=self.lm)
        self.app = create_app(
            config=self.cfg,
            manager=self.pm,
            history_store=self.store,
            local_media=self.lm,
            download_manager=self.dm,
        )
        self.client = TestClient(self.app)

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_downloads_enriches_saved_progress_and_play_auto_resumes(self):
        # Seed watch progress + completed download job
        self.store.upsert_progress(
            imdb_id="tt33764258",
            title="The Odyssey",
            media_type="movie",
            position_sec=8180.0,
            duration_sec=10355.7,
            source="local",
        )
        with self.dm._connect() as conn:
            conn.execute(
                """
                INSERT INTO download_jobs (
                    job_id, imdb_id, title, media_type, year, poster, season, episode,
                    status, message, total_bytes, downloaded_bytes, created_at, updated_at, completed_at
                ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 'completed', 'done', 1000, 1000, 1.0, 2.0, 2.0)
                """,
                ("job123", "tt33764258", "The Odyssey", "movie", "2026", ""),
            )

        r_dl = self.client.get("/api/downloads")
        self.assertEqual(r_dl.status_code, 200)
        jobs = r_dl.json()["jobs"]
        self.assertEqual(len(jobs), 1)
        self.assertIn("saved_progress", jobs[0])
        self.assertEqual(jobs[0]["saved_progress"]["position_sec"], 8180.0)

        # POST /api/play without resume_from_sec passes resume_from_sec=None, from_start=False
        with patch.object(self.pm, "start_playback", return_value={"status": "starting"}) as m_play:
            r_play = self.client.post(
                "/api/play",
                json={"title": "The Odyssey", "imdb_id": "tt33764258", "candidates": []},
            )
            self.assertEqual(r_play.status_code, 200)
            kwargs = m_play.call_args.kwargs
            self.assertIsNone(kwargs["resume_from_sec"])
            self.assertFalse(kwargs["from_start"])

        # UI exposes clear "Watch from Start" buttons in Detail, Downloads, and Remote controls
        r_idx = self.client.get("/")
        self.assertEqual(r_idx.status_code, 200)
        self.assertIn("restartPlaybackFromStart()", r_idx.text)
        self.assertIn("↺ צפייה מהתחלה", r_idx.text)
        self.assertIn("↺ מהתחלה", r_idx.text)


if __name__ == "__main__":
    unittest.main()
