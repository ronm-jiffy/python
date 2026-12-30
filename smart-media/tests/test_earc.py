"""100% Dry Automated Test Suite for Section 6: eARC Diagnostics & Tiered Soft Reset."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from config import Config
from earc_diagnostics import ProbeResult, diagnose_earc_health, perform_earc_soft_reset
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


if __name__ == "__main__":
    unittest.main()
