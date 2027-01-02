"""100% Dry Automated Test Suite for Section 6: eARC Diagnostics & Tiered Soft Reset."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from config import Config
from earc_diagnostics import (
    EarcAutoHealWatchdog,
    ProbeResult,
    diagnose_earc_health,
    perform_earc_soft_reset,
    probe_ambeo_soundbar,
)
from history_store import HistoryStore

try:
    from fastapi.testclient import TestClient
    from web_app import create_app

    HAS_FASTAPI = True
except ImportError:
    HAS_FASTAPI = False


class TestEarcDiagnosticsDry(unittest.TestCase):
    def test_all_six_failure_stages_and_healthy(self) -> None:
        ok_rest = lambda _ip: ProbeResult("tv_rest", True, 5.0, {"is_awake": True})
        ok_dlna = lambda _ip: ProbeResult("tv_dlna_audio", True, 6.0, {"port_9197": "open", "volume": 15})
        no_ambeo = lambda _ip: ProbeResult("ambeo_soundbar", True, 0.0, {"configured": False})

        # 1. Healthy
        r = diagnose_earc_health("10.0.1.197", "", ok_rest, ok_dlna, no_ambeo)
        self.assertTrue(r["healthy"])
        self.assertEqual(r["failure_stage"], "healthy")

        # 2. TV unreachable
        r = diagnose_earc_health(
            "10.0.1.197",
            "",
            lambda _ip: ProbeResult("tv_rest", False, error="timeout"),
            lambda _ip: ProbeResult("tv_dlna_audio", False, error="refused"),
            no_ambeo,
        )
        self.assertFalse(r["healthy"])
        self.assertEqual(r["failure_stage"], "tv_unreachable")

        # 3. TV standby
        r = diagnose_earc_health(
            "10.0.1.197",
            "",
            lambda _ip: ProbeResult("tv_rest", True, details={"is_awake": False, "power_state": "standby"}),
            ok_dlna,
            no_ambeo,
        )
        self.assertEqual(r["failure_stage"], "tv_standby")

        # 4. DLNA stuck
        r = diagnose_earc_health(
            "10.0.1.197",
            "",
            ok_rest,
            lambda _ip: ProbeResult("tv_dlna_audio", False, error="port 9197 closed"),
            no_ambeo,
        )
        self.assertEqual(r["failure_stage"], "dlna_stuck")

        # 5. Ambeo unreachable
        r = diagnose_earc_health(
            "10.0.1.197",
            "10.0.1.210",
            ok_rest,
            ok_dlna,
            lambda _ip: ProbeResult("ambeo_soundbar", False, details={"configured": True}, error="timeout"),
        )
        self.assertEqual(r["failure_stage"], "ambeo_unreachable")

        # 6. Ambeo on wrong input
        r = diagnose_earc_health(
            "10.0.1.197",
            "10.0.1.210",
            ok_rest,
            ok_dlna,
            lambda _ip: ProbeResult(
                "ambeo_soundbar",
                True,
                details={"configured": True, "active_input": "Bluetooth", "is_earc_input": False},
            ),
        )
        self.assertEqual(r["failure_stage"], "ambeo_wrong_input")

        # 7. Audio output desync (RenderingControl SOAP error)
        r = diagnose_earc_health(
            "10.0.1.197",
            "",
            ok_rest,
            lambda _ip: ProbeResult("tv_dlna_audio", True, details={"port_9197": "open", "volume_error": "HTTP 500"}),
            no_ambeo,
        )
        self.assertEqual(r["failure_stage"], "audio_output_desync")

    def test_stage1_audio_toggle_recovers_without_tv_reboot(self) -> None:
        calls = {"keys": [], "reboot": 0, "ambeo": 0, "diag": 0}

        def fake_diag():
            calls["diag"] += 1
            if calls["diag"] == 1:
                return {"healthy": False, "failure_stage": "ambeo_wrong_input", "recommendation": "toggle"}
            return {"healthy": True, "failure_stage": "healthy", "recommendation": "ok"}

        res = perform_earc_soft_reset(
            tv_ip="10.0.1.197",
            ambeo_ip="10.0.1.210",
            strategy="auto",
            dry_run=False,
            diagnose_fn=fake_diag,
            send_key_fn=lambda k: calls["keys"].append(k) or True,
            soft_reboot_fn=lambda: calls.__setitem__("reboot", calls["reboot"] + 1) or {"ok": True},
            ambeo_select_tv_fn=lambda: calls.__setitem__("ambeo", calls["ambeo"] + 1),
            sleep_fn=lambda _s: None,
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["stage_used"], "audio_toggle")
        self.assertEqual(calls["ambeo"], 1)
        self.assertEqual(calls["keys"], ["KEY_MUTE", "KEY_MUTE"])
        self.assertEqual(calls["reboot"], 0)

    def test_stage1_escalates_to_stage2_soft_reboot_and_recovers(self) -> None:
        calls = {"keys": [], "reboot": 0, "diag": 0}

        def fake_diag():
            calls["diag"] += 1
            # 1=before, 2=after stage1 (still stuck), 3=poll#1 after reboot (recovering), 4=poll#2 (healthy!)
            if calls["diag"] <= 3:
                return {"healthy": False, "failure_stage": "dlna_stuck", "recommendation": "reboot"}
            return {"healthy": True, "failure_stage": "healthy", "recommendation": "ok"}

        res = perform_earc_soft_reset(
            tv_ip="10.0.1.197",
            ambeo_ip="",
            strategy="auto",
            dry_run=False,
            diagnose_fn=fake_diag,
            send_key_fn=lambda k: calls["keys"].append(k) or True,
            soft_reboot_fn=lambda: calls.__setitem__("reboot", calls["reboot"] + 1) or {"ok": True},
            sleep_fn=lambda _s: None,
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["stage_used"], "soft_reboot")
        self.assertEqual(calls["reboot"], 1)
        self.assertTrue(any(s["step"] == "stage2_verify_recovery" and s["status"] == "recovered" for s in res["steps"]))

    def test_dry_run_never_touches_hardware(self) -> None:
        hw_touched = {"count": 0}

        def forbid(*_a, **_kw):
            hw_touched["count"] += 1
            raise AssertionError("Hardware function must NOT be called during dry_run=True!")

        res = perform_earc_soft_reset(
            tv_ip="10.0.1.197",
            ambeo_ip="10.0.1.210",
            strategy="auto",
            dry_run=True,
            diagnose_fn=lambda: {"healthy": False, "failure_stage": "dlna_stuck", "recommendation": "sim"},
            send_key_fn=forbid,
            soft_reboot_fn=forbid,
            ambeo_select_tv_fn=forbid,
            sleep_fn=lambda _s: None,
        )
        self.assertTrue(res["ok"])
        self.assertTrue(res["dry_run"])
        self.assertEqual(hw_touched["count"], 0)
        self.assertEqual(res["stage_used"], "soft_reboot")

    @unittest.skipUnless(HAS_FASTAPI, "FastAPI not installed in local environment")
    def test_earc_api_and_mcp_dry_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            store = HistoryStore(db_path=Path(tmp) / "test.db")
            app = create_app(config=Config(tv_ip="10.0.1.197"), history_store=store)
            client = TestClient(app)

            r_diag = client.get("/api/earc/diagnose?dry_run=true")
            self.assertEqual(r_diag.status_code, 200)
            self.assertTrue(r_diag.json()["healthy"])

            r_reset = client.post("/api/earc/soft-reset", json={"strategy": "auto", "dry_run": True})
            self.assertEqual(r_reset.status_code, 200)
            self.assertTrue(r_reset.json()["dry_run"])
            self.assertTrue(r_reset.json()["ok"])

            # MCP tool dry-run call
            r_mcp = client.post(
                "/mcp",
                json={
                    "jsonrpc": "2.0",
                    "id": 42,
                    "method": "tools/call",
                    "params": {
                        "name": "diagnose_earc",
                        "arguments": {"dry_run": True, "soft_reset": True, "strategy": "auto"},
                    },
                },
            )
            self.assertEqual(r_mcp.status_code, 200)
            body = r_mcp.json()["result"]
            self.assertFalse(body["isError"])
            self.assertTrue(body["structuredContent"]["dry_run"])

            # Ambeo restart & calibration dry-run endpoints
            store.set_setting("ambeo_ip", "10.0.1.221")
            r_amb_rst = client.post("/api/earc/ambeo-restart", json={"dry_run": True})
            self.assertEqual(r_amb_rst.status_code, 200)
            self.assertTrue(r_amb_rst.json()["ok"])
            self.assertTrue(r_amb_rst.json()["dry_run"])

            r_amb_cal = client.post("/api/earc/ambeo-calibration", json={"action": "start", "dry_run": True})
            self.assertEqual(r_amb_cal.status_code, 200)
            self.assertEqual(r_amb_cal.json()["action"], "start")

            r_wd = client.get("/api/earc/watchdog")
            self.assertEqual(r_wd.status_code, 200)
            self.assertTrue(r_wd.json()["enabled"])

    def test_stage1b_ambeo_reboot_recovers_without_tv_reboot(self) -> None:
        calls = {"keys": [], "tv_reboot": 0, "ambeo_reboot": 0, "diag": 0}

        def fake_diag():
            calls["diag"] += 1
            if calls["diag"] <= 2:
                return {"healthy": False, "failure_stage": "audio_output_desync", "recommendation": "reset"}
            return {"healthy": True, "failure_stage": "healthy", "recommendation": "ok"}

        res = perform_earc_soft_reset(
            tv_ip="10.0.1.197",
            ambeo_ip="10.0.1.221",
            strategy="auto",
            dry_run=False,
            diagnose_fn=fake_diag,
            send_key_fn=lambda k: calls["keys"].append(k) or True,
            soft_reboot_fn=lambda: calls.__setitem__("tv_reboot", calls["tv_reboot"] + 1) or {"ok": True},
            ambeo_select_tv_fn=lambda: None,
            ambeo_reboot_fn=lambda: calls.__setitem__("ambeo_reboot", calls["ambeo_reboot"] + 1) or {"ok": True},
            sleep_fn=lambda _s: None,
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["stage_used"], "ambeo_reboot")
        self.assertEqual(calls["ambeo_reboot"], 1)
        self.assertEqual(calls["tv_reboot"], 0)

    def test_detects_earc_no_audio_signal_and_watchdog_auto_heals(self) -> None:
        ok_rest = lambda _ip: ProbeResult("tv_rest", True, 5.0, {"is_awake": True})
        ok_dlna = lambda _ip: ProbeResult("tv_dlna_audio", True, 6.0, {"port_9197": "open", "volume": 0, "muted": False})

        # Unmuted Ambeo on HDMI TV with 0 channels / 0 Hz -> earc_no_audio_signal!
        silent_ambeo = lambda _ip: ProbeResult(
            "ambeo_soundbar",
            True,
            10.0,
            {
                "configured": True,
                "ip": "10.0.1.221",
                "active_input": "HDMI TV",
                "is_earc_input": True,
                "audio_channels": 0,
                "sample_frequency": 0,
                "has_audio_signal": False,
                "muted": False,
            },
        )
        r_silent = diagnose_earc_health("10.0.1.197", "10.0.1.221", ok_rest, ok_dlna, silent_ambeo)
        self.assertFalse(r_silent["healthy"])
        self.assertEqual(r_silent["failure_stage"], "earc_no_audio_signal")

        # Intentionally muted Ambeo -> do NOT flag as broken eARC
        muted_ambeo = lambda _ip: ProbeResult(
            "ambeo_soundbar",
            True,
            10.0,
            {
                "configured": True,
                "ip": "10.0.1.221",
                "active_input": "HDMI TV",
                "is_earc_input": True,
                "audio_channels": 0,
                "sample_frequency": 0,
                "has_audio_signal": False,
                "muted": True,
            },
        )
        r_muted = diagnose_earc_health("10.0.1.197", "10.0.1.221", ok_rest, ok_dlna, muted_ambeo)
        self.assertTrue(r_muted["healthy"])

        # Watchdog requires 2 consecutive polls, heals once, respects cooldown!
        state = {"heals": 0, "recovered": False, "now": 1000.0}

        def fake_diag(_tv, _amb):
            if state["recovered"]:
                return {
                    "healthy": True,
                    "failure_stage": "healthy",
                    "probes": {"ambeo_soundbar": {"details": {"audio_codec": "pcm", "audio_channels": 2, "sample_frequency": 48000}}},
                }
            return {"healthy": False, "failure_stage": "earc_no_audio_signal", "probes": {}}

        def fake_heal(_amb, _tv):
            state["heals"] += 1
            state["recovered"] = True
            return {"ok": True, "actions": ["ambeo_refresh_poll", "ambeo_select_hdmiarc"]}

        wd = EarcAutoHealWatchdog(
            get_tv_ip=lambda: "10.0.1.197",
            get_ambeo_ip=lambda: "10.0.1.221",
            confirm_polls=2,
            cooldown_sec=600.0,
            diagnose_fn=fake_diag,
            heal_fn=fake_heal,
            sleep_fn=lambda _s: None,
            clock_fn=lambda: state["now"],
        )

        # Tick 1: observes only (no heal yet)
        t1 = wd.tick()
        self.assertEqual(t1["action"], "observing")
        self.assertEqual(state["heals"], 0)

        # Tick 2: sustained silence -> auto-heals and recovers!
        t2 = wd.tick()
        self.assertEqual(t2["action"], "healed")
        self.assertTrue(t2["recovered"])
        self.assertEqual(state["heals"], 1)

        # If silence returns within 10-minute cooldown -> cooldown blocks spam!
        state["recovered"] = False
        state["now"] = 1050.0
        wd.tick()  # streak 1
        t_cd = wd.tick()  # streak 2, inside cooldown
        self.assertEqual(t_cd["action"], "cooldown")
        self.assertEqual(state["heals"], 1)

    def test_ambeo_probe_empty_input_and_spotify_guard(self) -> None:
        """Empty active_input or Spotify Connect must set is_earc_input=False and never trigger earc_no_audio_signal."""
        ok_rest = lambda _ip: ProbeResult("tv_rest", True, 5.0, {"is_awake": True})
        ok_dlna = lambda _ip: ProbeResult("tv_dlna_audio", True, 6.0, {"port_9197": "open", "volume": 15, "muted": False})

        # Case 1: Empty active_input and empty popcorn:inputChange/selected -> is_earc_input=False
        def fake_get_empty(_ip, path, **_kw):
            if path == "player:player/data":
                return [{"value": {"state": "stopped", "trackRoles": {"title": "", "mediaData": {"resources": [{"nrAudioChannels": 0, "sampleFrequency": 0}]}}}}]
            if path == "popcorn:inputChange/selected":
                return []
            if path == "settings:/mediaPlayer/mute":
                return [{"bool_": False}]
            return []

        with patch("earc_diagnostics._ambeo_get", side_effect=fake_get_empty):
            res = probe_ambeo_soundbar("10.0.1.221")
        self.assertTrue(res.ok)
        self.assertFalse(res.details["is_earc_input"])
        diag = diagnose_earc_health("10.0.1.197", "10.0.1.221", ok_rest, ok_dlna, lambda _ip: res)
        self.assertNotEqual(diag["failure_stage"], "earc_no_audio_signal")

        # Case 2: Spotify Connect active (serviceID='spotify', even if track title mentions 'TV')
        def fake_get_spotify(_ip, path, **_kw):
            if path == "player:player/data":
                return [{
                    "value": {
                        "state": "playing",
                        "trackRoles": {
                            "title": "TV Party",
                            "mediaData": {
                                "metaData": {"serviceID": "spotify"},
                                "resources": [{"nrAudioChannels": 0, "sampleFrequency": 0}],
                            },
                        },
                    }
                }]
            if path == "popcorn:inputChange/selected":
                return [{"value": {"popcornInputId": "hdmiarc"}}]
            if path == "settings:/mediaPlayer/mute":
                return [{"bool_": False}]
            return []

        with patch("earc_diagnostics._ambeo_get", side_effect=fake_get_spotify):
            res_sp = probe_ambeo_soundbar("10.0.1.221")
        self.assertTrue(res_sp.ok)
        self.assertFalse(res_sp.details["is_earc_input"])
        self.assertEqual(res_sp.details["service_id"], "spotify")
        diag_sp = diagnose_earc_health("10.0.1.197", "10.0.1.221", ok_rest, ok_dlna, lambda _ip: res_sp)
        self.assertNotEqual(diag_sp["failure_stage"], "earc_no_audio_signal")

        # Case 3: popcorn:inputChange/selected reports 'spotify' with empty title
        def fake_get_sel_spotify(_ip, path, **_kw):
            if path == "player:player/data":
                return [{"value": {"state": "playing", "trackRoles": {"title": "", "mediaData": {"resources": [{"nrAudioChannels": 0, "sampleFrequency": 0}]}}}}]
            if path == "popcorn:inputChange/selected":
                return [{"value": {"popcornInputId": "spotify"}}]
            if path == "settings:/mediaPlayer/mute":
                return [{"bool_": False}]
            return []

        with patch("earc_diagnostics._ambeo_get", side_effect=fake_get_sel_spotify):
            res_sel = probe_ambeo_soundbar("10.0.1.221")
        self.assertTrue(res_sel.ok)
        self.assertFalse(res_sel.details["is_earc_input"])
        self.assertEqual(res_sel.details["selected_input"], "spotify")
        diag_sel = diagnose_earc_health("10.0.1.197", "10.0.1.221", ok_rest, ok_dlna, lambda _ip: res_sel)
        self.assertNotEqual(diag_sel["failure_stage"], "earc_no_audio_signal")

        # Case 4: Real HDMI eARC silence still triggers earc_no_audio_signal
        def fake_get_earc_silent(_ip, path, **_kw):
            if path == "player:player/data":
                return [{"value": {"state": "playing", "trackRoles": {"title": "HDMI TV", "mediaData": {"resources": [{"nrAudioChannels": 0, "sampleFrequency": 0}]}}}}]
            if path == "popcorn:inputChange/selected":
                return [{"value": {"popcornInputId": "hdmiarc"}}]
            if path == "settings:/mediaPlayer/mute":
                return [{"bool_": False}]
            return []

        with patch("earc_diagnostics._ambeo_get", side_effect=fake_get_earc_silent):
            res_earc = probe_ambeo_soundbar("10.0.1.221")
        self.assertTrue(res_earc.ok)
        self.assertTrue(res_earc.details["is_earc_input"])
        diag_earc = diagnose_earc_health("10.0.1.197", "10.0.1.221", ok_rest, ok_dlna, lambda _ip: res_earc)
        self.assertEqual(diag_earc["failure_stage"], "earc_no_audio_signal")


if __name__ == "__main__":
    unittest.main()
