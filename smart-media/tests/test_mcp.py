"""Unit tests for the smart-media MCP Server (Streamable HTTP + JSON-RPC 2.0)."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

try:
    from fastapi.testclient import TestClient
    from web_app import create_app

    HAS_FASTAPI = True
except ImportError:
    HAS_FASTAPI = False

from config import Config
from history_store import HistoryStore
from media_search import MediaTitle
from quality_scorer import TorrentCandidate


@unittest.skipUnless(HAS_FASTAPI, "FastAPI not installed in this Python environment")
class TestSmartMediaMCP(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.store = HistoryStore(db_path=Path(self._tmp.name) / "mcp_test.db")
        self.cfg = Config(tv_ip="", tv_mac="")
        self.app = create_app(config=self.cfg, history_store=self.store)
        self.client = TestClient(self.app)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _rpc(self, method: str, params=None, req_id=1):
        payload = {"jsonrpc": "2.0", "method": method}
        if req_id is not None:
            payload["id"] = req_id
        if params is not None:
            payload["params"] = params
        return self.client.post("/mcp", json=payload)

    def test_mcp_discovery_initialize_ping_and_tools_list(self) -> None:
        info_res = self.client.get("/mcp")
        self.assertEqual(info_res.status_code, 200)
        info = info_res.json()
        self.assertEqual(info["server"]["name"], "smart-media")
        self.assertIn("play_on_tv", info["tools"])

        init_res = self._rpc("initialize", {"protocolVersion": "2025-03-26"})
        self.assertEqual(init_res.status_code, 200)
        self.assertIn("Mcp-Session-Id", init_res.headers)
        body = init_res.json()
        self.assertEqual(body["result"]["protocolVersion"], "2025-03-26")
        self.assertEqual(body["result"]["serverInfo"]["name"], "smart-media")

        notif_res = self._rpc("notifications/initialized", req_id=None)
        self.assertEqual(notif_res.status_code, 202)

        ping_res = self._rpc("ping")
        self.assertEqual(ping_res.status_code, 200)
        self.assertEqual(ping_res.json()["result"], {})

        tools_res = self._rpc("tools/list")
        self.assertEqual(tools_res.status_code, 200)
        tool_names = {t["name"] for t in tools_res.json()["result"]["tools"]}
        self.assertTrue(
            {
                "search_media",
                "get_continue_watching",
                "get_recommendations",
                "get_series_episodes",
                "play_on_tv",
                "get_tv_status",
                "control_tv_playback",
                "set_subtitles",
                "tv_power",
            }.issubset(tool_names)
        )

    def test_mcp_resources_list_and_read(self) -> None:
        res = self._rpc("resources/list")
        self.assertEqual(res.status_code, 200)
        uris = {r["uri"] for r in res.json()["result"]["resources"]}
        self.assertIn("smartmedia://status", uris)
        self.assertIn("smartmedia://continue-watching", uris)

        read_res = self._rpc("resources/read", {"uri": "smartmedia://status"})
        self.assertEqual(read_res.status_code, 200)
        text = read_res.json()["result"]["contents"][0]["text"]
        parsed = json.loads(text)
        self.assertEqual(parsed["status"], "idle")

    def test_mcp_play_on_tv_one_shot_with_smart_resume(self) -> None:
        self.store.upsert_progress(
            imdb_id="tt1375666",
            title="Inception",
            media_type="movie",
            year="2010",
            position_sec=1200.0,
            duration_sec=8880.0,
        )

        mock_title = MediaTitle(
            imdb_id="tt1375666",
            name="Inception",
            year="2010",
            media_type="movie",
            runtime_minutes=148.0,
            poster="https://example.com/inception.jpg",
        )
        mock_stream = TorrentCandidate(
            title="Inception.2010.2160p.HDR10.DDP5.1.HEVC.mkv",
            info_hash="a" * 40,
            size_bytes=18 * 1024 ** 3,
            seeders=120,
            provider="TorrentGalaxy",
        )

        captured_play = {}

        def fake_start_playback(**kwargs):
            captured_play.update(kwargs)
            return {"session_id": 7, "status": "starting"}

        with (
            patch("mcp_server.search_titles", return_value=[mock_title]),
            patch("mcp_server.get_title_metadata", return_value=mock_title),
            patch("mcp_server.fetch_torrentio_streams", return_value=[mock_stream]),
            patch("mcp_server.fetch_torrentsdb_streams", return_value=[]),
            patch("playback_manager.PlaybackManager.start_playback", side_effect=fake_start_playback),
        ):
            res = self._rpc(
                "tools/call",
                {
                    "name": "play_on_tv",
                    "arguments": {"query": "Inception", "media_type": "movie"},
                },
            )

        self.assertEqual(res.status_code, 200)
        result = res.json()["result"]
        self.assertFalse(result["isError"])
        data = result["structuredContent"]
        self.assertTrue(data["started"])
        self.assertEqual(data["imdb_id"], "tt1375666")
        self.assertEqual(data["resume_from_sec"], 1200.0)
        self.assertEqual(captured_play["resume_from_sec"], 1200.0)
        self.assertEqual(captured_play["subtitle_mode"], "auto")

    def test_mcp_control_stop_and_unknown_tool(self) -> None:
        res = self._rpc("tools/call", {"name": "control_tv_playback", "arguments": {"action": "stop"}})
        self.assertEqual(res.status_code, 200)
        self.assertFalse(res.json()["result"]["isError"])
        self.assertEqual(res.json()["result"]["structuredContent"]["status"], "idle")

        bad = self._rpc("tools/call", {"name": "nonexistent_tool", "arguments": {}})
        self.assertEqual(bad.status_code, 200)
        self.assertIn("error", bad.json())
        self.assertEqual(bad.json()["error"]["code"], -32601)

    def test_mcp_control_tv_playback_play_pause_seek_stop_real_pm(self) -> None:
        """Regression test against real PlaybackManager methods (remote_play/remote_pause/remote_seek/stop)."""
        fake_dlna = MagicMock()

        with patch("playback_manager.PlaybackManager._require_dlna", return_value=fake_dlna):
            # play
            res_play = self._rpc("tools/call", {"name": "control_tv_playback", "arguments": {"action": "play"}})
            self.assertEqual(res_play.status_code, 200)
            body_play = res_play.json()["result"]
            self.assertFalse(body_play["isError"], body_play)
            self.assertEqual(body_play["structuredContent"]["status"], "playing")
            fake_dlna.play.assert_called_once()

            # pause
            res_pause = self._rpc("tools/call", {"name": "control_tv_playback", "arguments": {"action": "pause"}})
            self.assertEqual(res_pause.status_code, 200)
            body_pause = res_pause.json()["result"]
            self.assertFalse(body_pause["isError"], body_pause)
            self.assertEqual(body_pause["structuredContent"]["status"], "paused")
            fake_dlna.pause.assert_called_once()

            # seek (absolute seconds)
            res_seek_abs = self._rpc(
                "tools/call",
                {"name": "control_tv_playback", "arguments": {"action": "seek", "seconds": 120}},
            )
            self.assertEqual(res_seek_abs.status_code, 200)
            body_seek_abs = res_seek_abs.json()["result"]
            self.assertFalse(body_seek_abs["isError"], body_seek_abs)
            self.assertEqual(fake_dlna.seek.call_count, 1)

            # seek (relative delta)
            res_seek_delta = self._rpc(
                "tools/call",
                {"name": "control_tv_playback", "arguments": {"action": "seek", "delta": 30}},
            )
            self.assertEqual(res_seek_delta.status_code, 200)
            body_seek_delta = res_seek_delta.json()["result"]
            self.assertFalse(body_seek_delta["isError"], body_seek_delta)
            self.assertEqual(fake_dlna.seek.call_count, 2)

            # stop
            res_stop = self._rpc("tools/call", {"name": "control_tv_playback", "arguments": {"action": "stop"}})
            self.assertEqual(res_stop.status_code, 200)
            body_stop = res_stop.json()["result"]
            self.assertFalse(body_stop["isError"], body_stop)
            self.assertEqual(body_stop["structuredContent"]["status"], "idle")


if __name__ == "__main__":
    unittest.main()
