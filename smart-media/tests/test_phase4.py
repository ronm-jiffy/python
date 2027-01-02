"""Unit and API tests for smart-media Phase 4 (Mobile Web App, Telemetry, Remote, eARC Soft Reboot)."""

from __future__ import annotations

import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

PROJECT_DIR = Path(__file__).resolve().parent.parent
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

from config import Config
from history_store import HistoryStore
from playback_manager import PlaybackManager
from quality_scorer import TorrentCandidate
from tv_control import soft_reboot_tv


class TestPlaybackManagerAndSoftReboot(unittest.TestCase):
    def test_playback_manager_pubsub_and_remote_controls(self):
        cfg = Config(tv_ip="10.0.1.197", advertised_host="10.0.1.238")
        with tempfile.TemporaryDirectory() as tmp:
            pm = PlaybackManager(config=cfg, history_store=HistoryStore(Path(tmp) / "test.db"))
            q = pm.subscribe()
            try:
                initial = q.get_nowait()
                self.assertEqual(initial["status"], "idle")

                mock_dlna = MagicMock()
                pm._dlna_client = mock_dlna
                pm._state["playback"]["duration_sec"] = 3600.0
                pm._state["playback"]["rel_time_sec"] = 100.0

                st_pause = pm.remote_pause()
                mock_dlna.pause.assert_called_once()
                self.assertEqual(st_pause["status"], "paused")

                st_seek = pm.remote_seek(delta=30)
                mock_dlna.seek.assert_called_once_with("0:02:10")
                self.assertEqual(st_seek["playback"]["rel_time"], "0:02:10")

                st_play = pm.remote_play()
                mock_dlna.play.assert_called_once()
                self.assertEqual(st_play["status"], "playing")

                st_stop = pm.stop()
                mock_dlna.stop.assert_called_once()
                self.assertEqual(st_stop["status"], "idle")

                # Subscriber received live state pushes
                self.assertFalse(q.empty())
            finally:
                pm.unsubscribe(q)

    def test_soft_reboot_uses_hold_key_power(self):
        calls = []

        class FakeSamsungTVWS:
            def __init__(self, host, port, token_file, timeout, name):
                calls.append(("init", host, port, token_file, name))

            def hold_key(self, key, seconds=3.0):
                calls.append(("hold_key", key, seconds))

        fake_mod = types.SimpleNamespace(SamsungTVWS=FakeSamsungTVWS)
        with patch.dict(sys.modules, {"samsungtvws": fake_mod}):
            res = soft_reboot_tv("10.0.1.197", port=8002, token_file="tv_token.txt", hold_seconds=3.5)

        self.assertTrue(res["ok"])
        self.assertEqual(res["action"], "soft_reboot")
        self.assertIn(("hold_key", "KEY_POWER", 3.5), calls)

    def test_adaptive_fallback_queue_promotes_practical_4k_after_top2(self):
        from playback_manager import build_adaptive_fallback_queue

        cands = [
            {"info_hash": "1", "size_bytes": 90 * 1024 ** 3, "seeders": 600, "score": 135, "tags": {"resolution": "2160p"}},
            {"info_hash": "2", "size_bytes": 85 * 1024 ** 3, "seeders": 500, "score": 132, "tags": {"resolution": "2160p"}},
            {"info_hash": "3", "size_bytes": 82 * 1024 ** 3, "seeders": 400, "score": 130, "tags": {"resolution": "2160p"}},
            {"info_hash": "4", "size_bytes": 80 * 1024 ** 3, "seeders": 350, "score": 129, "tags": {"resolution": "2160p"}},
            {"info_hash": "5", "size_bytes": 18 * 1024 ** 3, "seeders": 250, "score": 120, "tags": {"resolution": "2160p"}},
            {"info_hash": "6", "size_bytes": 8 * 1024 ** 3, "seeders": 180, "score": 105, "tags": {"resolution": "1080p"}},
        ]
        ordered = build_adaptive_fallback_queue(cands, runtime_minutes=140.0, max_attempts=20)
        hashes = [c["info_hash"] for c in ordered]
        # Top 2 stay first, then practical 18GB 4K (#5) & 8GB 1080p (#6) come BEFORE remaining 82GB/80GB mega-remuxes!
        self.assertEqual(hashes[:4], ["1", "2", "5", "6"])
        self.assertEqual(len(hashes), 6)


try:
    import fastapi  # noqa: F401
    from fastapi.testclient import TestClient  # type: ignore

    HAS_FASTAPI_TESTCLIENT = True
except Exception:
    HAS_FASTAPI_TESTCLIENT = False


@unittest.skipUnless(HAS_FASTAPI_TESTCLIENT, "FastAPI TestClient (httpx) not installed in this Python env")
class TestWebAppEndpoints(unittest.TestCase):
    def setUp(self):
        from web_app import create_app

        self.tmpdir = tempfile.TemporaryDirectory()
        self.store = HistoryStore(Path(self.tmpdir.name) / "test.db")
        self.cfg = Config(tv_ip="10.0.1.197", tv_mac="4C-C9-5E-F6-B6-C1", advertised_host="10.0.1.238")
        self.pm = PlaybackManager(config=self.cfg, history_store=self.store)
        self.app = create_app(config=self.cfg, manager=self.pm, history_store=self.store)
        self.client = TestClient(self.app)

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_index_serves_rtl_mobile_ui(self):
        resp = self.client.get("/")
        self.assertEqual(resp.status_code, 200)
        self.assertIn('dir="rtl"', resp.text)
        self.assertIn("smart-media", resp.text)
        self.assertIn("Soft Reboot", resp.text)

    def test_health_and_status_endpoints(self):
        with patch.object(self.pm.ts_client, "ping", return_value="MatriX.153"), patch(
            "web_app.get_tv_info",
            return_value=types.SimpleNamespace(name="Samsung Q80", model_name="QE65Q80T"),
        ):
            resp = self.client.get("/api/health")
        self.assertEqual(resp.status_code, 200)
        data = resp.json()
        self.assertTrue(data["torrserver"]["online"])
        self.assertTrue(data["tv"]["online"])
        self.assertEqual(data["tv"]["model"], "QE65Q80T")

        st = self.client.get("/api/status").json()
        self.assertEqual(st["status"], "idle")

        logs_resp = self.client.get("/api/logs?lines=50")
        self.assertEqual(logs_resp.status_code, 200)
        self.assertIn("lines", logs_resp.json())

    def test_streams_endpoint_ranks_and_blocks_dv_only(self):
        fake_cands = [
            TorrentCandidate(
                title="Movie.2024.2160p.DV.HEVC.mkv",
                info_hash="a" * 40,
                size_bytes=20 * 1024 ** 3,
                seeders=100,
                raw_description="4k DV",
            ),
            TorrentCandidate(
                title="Movie.2024.2160p.HDR10+.HEVC.DDP5.1.Atmos.mkv",
                info_hash="b" * 40,
                size_bytes=22 * 1024 ** 3,
                seeders=60,
                raw_description="4k HDR10+",
            ),
        ]
        with patch("web_app.get_title_metadata", return_value=None), patch(
            "web_app.fetch_torrentio_streams", return_value=fake_cands
        ), patch("web_app.fetch_torrentsdb_streams", return_value=[]):
            resp = self.client.get("/api/streams/tt1375666?type=movie")
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["playable_count"], 1)
        self.assertEqual(body["blocked_count"], 1)
        self.assertEqual(body["playable"][0]["info_hash"], "b" * 40)
        self.assertIn("Dolby Vision only", body["blocked"][0]["block_reason"])

    def test_remote_and_soft_reboot_endpoints(self):
        mock_dlna = MagicMock()
        self.pm._dlna_client = mock_dlna
        self.pm._state["playback"]["duration_sec"] = 1000.0
        self.pm._state["playback"]["rel_time_sec"] = 50.0

        r_pause = self.client.post("/api/remote/pause")
        self.assertEqual(r_pause.status_code, 200)
        r_seek = self.client.post("/api/remote/seek", json={"delta": 30})
        self.assertEqual(r_seek.status_code, 200)
        r_stop = self.client.post("/api/remote/stop")
        self.assertEqual(r_stop.status_code, 200)

        with patch("web_app.soft_reboot_tv", return_value={"ok": True, "action": "soft_reboot"}) as m_reb:
            r_reb = self.client.post("/api/tv/soft-reboot", json={"hold_seconds": 3.5})
            self.assertEqual(r_reb.status_code, 200)
            self.assertTrue(r_reb.json()["ok"])
            m_reb.assert_called_once()

        with patch.object(self.pm, "switch_subtitle", return_value={"status": "playing", "subtitle": {"lang": "heb"}}) as m_sub:
            r_sub = self.client.post(
                "/api/remote/subtitle",
                json={"subtitle_mode": "custom", "subtitle_url": "http://ex/s.srt", "subtitle_name": "Heb", "subtitle_lang": "heb"},
            )
            self.assertEqual(r_sub.status_code, 200)
            self.assertEqual(r_sub.json()["subtitle"]["lang"], "heb")
            m_sub.assert_called_once()


if __name__ == "__main__":
    unittest.main()
