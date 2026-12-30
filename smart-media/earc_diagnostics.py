"""eARC Diagnostics & Tiered Soft-Reset Recovery for Samsung QE65Q80T <-> Sennheiser Ambeo Plus.

Designed to isolate and recover HDMI-eARC handshake failures between the TV and soundbar:
- Passive, non-intrusive diagnostics (TV REST :8001, DLNA AVTransport & RenderingControl :9197,
  and optional Sennheiser Ambeo local REST API on port 80).
- Tiered Soft Reset recovery:
    Stage 1 ('audio_toggle'): lightweight HDMI-CEC / input re-trigger (no TV reboot).
    Stage 2 ('soft_reboot'):  full Tizen OS cold reboot via 3.5s KEY_POWER hold.
- Full `dry_run=True` support for safe automated testing without touching physical hardware.
"""

from __future__ import annotations

import json
import socket
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import asdict, dataclass, field
from typing import Any, Callable, Dict, List, Optional

from app_logger import get_logger
from tv_control import DEFAULT_TV_TOKEN_FILE, get_tv_info, send_remote_key, soft_reboot_tv

earc_logger = get_logger("earc")

RENDERING_CONTROL_SERVICE = "urn:schemas-upnp-org:service:RenderingControl:1"


@dataclass
class ProbeResult:
    name: str
    ok: bool
    latency_ms: float = 0.0
    details: Dict[str, Any] = field(default_factory=dict)
    error: str = ""

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


def probe_tv_rest(tv_ip: str, port: int = 8001, timeout: float = 3.0) -> ProbeResult:
    """Passive read-only probe of Samsung REST API (:8001/api/v2/)."""
    t0 = time.monotonic()
    if not tv_ip:
        return ProbeResult(name="tv_rest", ok=False, error="TV IP not configured")
    try:
        info = get_tv_info(tv_ip, port=port, timeout=timeout)
        dev = (info.raw or {}).get("device", {})
        power_state = str(dev.get("PowerState") or "on").lower()
        return ProbeResult(
            name="tv_rest",
            ok=True,
            latency_ms=round((time.monotonic() - t0) * 1000.0, 1),
            details={
                "name": info.name,
                "model": info.model_name,
                "os": info.os_name,
                "power_state": power_state,
                "is_awake": power_state not in ("standby", "off"),
            },
        )
    except Exception as exc:
        return ProbeResult(
            name="tv_rest",
            ok=False,
            latency_ms=round((time.monotonic() - t0) * 1000.0, 1),
            error=str(exc),
        )


def _soap_rendering_control(tv_ip: str, action: str, inner_xml: str, timeout: float = 4.0) -> str:
    url = f"http://{tv_ip}:9197/upnp/control/RenderingControl1"
    envelope = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
        's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
        "<s:Body>"
        f'<u:{action} xmlns:u="{RENDERING_CONTROL_SERVICE}">{inner_xml}</u:{action}>'
        "</s:Body></s:Envelope>"
    ).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=envelope,
        method="POST",
        headers={
            "Content-Type": 'text/xml; charset="utf-8"',
            "SOAPACTION": f'"{RENDERING_CONTROL_SERVICE}#{action}"',
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def probe_tv_dlna_audio(tv_ip: str, timeout: float = 3.0) -> ProbeResult:
    """Passive probe of Samsung DLNA port 9197 + RenderingControl volume/mute state."""
    t0 = time.monotonic()
    if not tv_ip:
        return ProbeResult(name="tv_dlna_audio", ok=False, error="TV IP not configured")
    try:
        with socket.create_connection((tv_ip, 9197), timeout=min(timeout, 2.0)):
            pass
    except OSError as exc:
        return ProbeResult(
            name="tv_dlna_audio",
            ok=False,
            latency_ms=round((time.monotonic() - t0) * 1000.0, 1),
            error=f"DLNA port 9197 unreachable: {exc}",
        )

    details: Dict[str, Any] = {"port_9197": "open"}
    try:
        vol_xml = _soap_rendering_control(
            tv_ip, "GetVolume", "<InstanceID>0</InstanceID><Channel>Master</Channel>", timeout=timeout
        )
        root = ET.fromstring(vol_xml)
        for el in root.iter():
            if el.tag.endswith("CurrentVolume") and el.text is not None:
                details["volume"] = int(el.text.strip())
    except Exception as exc:
        details["volume_error"] = str(exc)

    try:
        mute_xml = _soap_rendering_control(
            tv_ip, "GetMute", "<InstanceID>0</InstanceID><Channel>Master</Channel>", timeout=timeout
        )
        root = ET.fromstring(mute_xml)
        for el in root.iter():
            if el.tag.endswith("CurrentMute") and el.text is not None:
                details["muted"] = el.text.strip() in ("1", "true", "True")
    except Exception as exc:
        details["mute_error"] = str(exc)

    return ProbeResult(
        name="tv_dlna_audio",
        ok=True,
        latency_ms=round((time.monotonic() - t0) * 1000.0, 1),
        details=details,
    )


def _ambeo_get(ambeo_ip: str, path: str, timeout: float = 3.0) -> Any:
    qs = urllib.parse.urlencode({"path": path, "roles": "value"})
    url = f"http://{ambeo_ip}/api/getData?{qs}"
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def _ambeo_set(ambeo_ip: str, path: str, value: Dict[str, Any], timeout: float = 4.0) -> Any:
    qs = urllib.parse.urlencode({"path": path, "roles": "activate", "value": json.dumps(value)})
    url = f"http://{ambeo_ip}/api/setData?{qs}"
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def probe_ambeo_soundbar(ambeo_ip: str, timeout: float = 3.0) -> ProbeResult:
    """Passive read-only probe of Sennheiser Ambeo Soundbar Plus local REST API (optional)."""
    t0 = time.monotonic()
    ip = (ambeo_ip or "").strip()
    if not ip:
        return ProbeResult(
            name="ambeo_soundbar",
            ok=True,
            details={"configured": False, "note": "SMART_MEDIA_AMBEO_IP not configured (optional)"},
        )
    try:
        player = _ambeo_get(ip, "player:player/data", timeout=timeout)
        state = ""
        active_input = ""
        if isinstance(player, list) and player:
            p0 = player[0]
            if isinstance(p0, dict):
                val = p0.get("value") or p0
                state = str(val.get("state") or "")
                track = val.get("trackRoles") or {}
                active_input = str(track.get("title") or val.get("mediaRoles", {}).get("title") or "")
        vol_data = None
        try:
            vol_data = _ambeo_get(ip, "player:volume", timeout=timeout)
        except Exception:
            pass
        vol_val = None
        if isinstance(vol_data, list) and vol_data and isinstance(vol_data[0], dict):
            vol_val = vol_data[0].get("i32_")

        # Check whether active input indicates HDMI/eARC/TV
        inp_low = active_input.lower()
        is_earc = any(k in inp_low for k in ("earc", "arc", "hdmi", "tv")) if inp_low else True
        return ProbeResult(
            name="ambeo_soundbar",
            ok=True,
            latency_ms=round((time.monotonic() - t0) * 1000.0, 1),
            details={
                "configured": True,
                "ip": ip,
                "state": state,
                "active_input": active_input,
                "is_earc_input": is_earc,
                "volume": vol_val,
            },
        )
    except Exception as exc:
        return ProbeResult(
            name="ambeo_soundbar",
            ok=False,
            latency_ms=round((time.monotonic() - t0) * 1000.0, 1),
            details={"configured": True, "ip": ip},
            error=str(exc),
        )


def diagnose_earc_health(
    tv_ip: str,
    ambeo_ip: str = "",
    tv_rest_probe: Callable[[str], ProbeResult] = probe_tv_rest,
    tv_dlna_probe: Callable[[str], ProbeResult] = probe_tv_dlna_audio,
    ambeo_probe: Callable[[str], ProbeResult] = probe_ambeo_soundbar,
) -> Dict[str, Any]:
    """Run full read-only eARC diagnostic suite and classify the exact failure stage."""
    rest_res = tv_rest_probe(tv_ip)
    dlna_res = tv_dlna_probe(tv_ip)
    ambeo_res = ambeo_probe(ambeo_ip)

    ambeo_configured = bool(ambeo_res.details.get("configured"))
    stage = "healthy"
    recommendation = "חיבור הטלוויזיה והשמע תקין — אין צורך באיפוס."
    healthy = True

    if not rest_res.ok and not dlna_res.ok:
        stage = "tv_unreachable"
        healthy = False
        recommendation = "הטלוויזיה כבויה או לא זמינה ברשת — נסה Wake-on-LAN."
    elif rest_res.ok and not rest_res.details.get("is_awake", True):
        stage = "tv_standby"
        healthy = False
        recommendation = "הטלוויזיה במצב Standby — הער את הטלוויזיה לפני בדיקת eARC."
    elif rest_res.ok and not dlna_res.ok:
        stage = "dlna_stuck"
        healthy = False
        recommendation = "שירות ה-DLNA/שמע של Tizen תקוע — מומלץ לבצע Soft Reboot (לחיצה ארוכה 3.5s על Power)."
    elif ambeo_configured and not ambeo_res.ok:
        stage = "ambeo_unreachable"
        healthy = False
        recommendation = "ה-Sennheiser Ambeo לא מגיב ברשת — בדוק שהוא דלוק או בצע Soft Reboot ל-TV להערת HDMI-CEC."
    elif ambeo_configured and ambeo_res.ok and not ambeo_res.details.get("is_earc_input", True):
        stage = "ambeo_wrong_input"
        healthy = False
        recommendation = (
            f"ה-Ambeo על כניסה '{ambeo_res.details.get('active_input')}' במקום HDMI eARC — "
            "בצע Soft Reset שלב 1 (audio_toggle) להחזרת כניסת TV/eARC."
        )
    elif dlna_res.ok and dlna_res.details.get("volume_error"):
        stage = "audio_output_desync"
        healthy = False
        recommendation = "בקרת השמע של הטלוויזיה (RenderingControl) החזירה שגיאה — מומלץ Soft Reset ל-eARC."

    report = {
        "timestamp": time.strftime("%Y-%m-%d %H:%M:%S"),
        "healthy": healthy,
        "failure_stage": stage,
        "recommendation": recommendation,
        "probes": {
            "tv_rest": rest_res.to_dict(),
            "tv_dlna_audio": dlna_res.to_dict(),
            "ambeo_soundbar": ambeo_res.to_dict(),
        },
    }
    earc_logger.info("eARC diagnose stage=%s healthy=%s", stage, healthy)
    return report


def perform_earc_soft_reset(
    tv_ip: str,
    ambeo_ip: str = "",
    strategy: str = "auto",  # "auto" | "audio_toggle" | "soft_reboot"
    token_file: Optional[str] = None,
    hold_seconds: float = 3.5,
    dry_run: bool = False,
    diagnose_fn: Optional[Callable[[], Dict[str, Any]]] = None,
    send_key_fn: Optional[Callable[[str], bool]] = None,
    soft_reboot_fn: Optional[Callable[[], Dict[str, Any]]] = None,
    ambeo_select_tv_fn: Optional[Callable[[], Any]] = None,
    sleep_fn: Callable[[float], None] = time.sleep,
) -> Dict[str, Any]:
    """Execute tiered eARC Soft Reset with before/after verification and full trace log.

    In `dry_run=True` mode, simulates execution steps and runs diagnostic evaluation
    without sending any hardware commands to the TV or soundbar.
    """
    steps: List[Dict[str, Any]] = []
    t_start = time.monotonic()

    def _log_step(step: str, status: str, detail: str = "") -> None:
        entry = {
            "elapsed_sec": round(time.monotonic() - t_start, 2),
            "step": step,
            "status": status,
            "detail": detail,
        }
        steps.append(entry)
        earc_logger.info("[eARC reset] %s (%s) %s", step, status, detail)

    diag = diagnose_fn or (lambda: diagnose_earc_health(tv_ip=tv_ip, ambeo_ip=ambeo_ip))
    before = diag()
    _log_step("pre_diagnose", "ok" if before["healthy"] else "issue", before["failure_stage"])

    tok = token_file or DEFAULT_TV_TOKEN_FILE
    do_key = send_key_fn or (lambda k: send_remote_key(tv_ip, k, token_file=tok))
    do_reboot = soft_reboot_fn or (
        lambda: soft_reboot_tv(tv_ip=tv_ip, token_file=tok, hold_seconds=hold_seconds)
    )
    do_ambeo_tv = ambeo_select_tv_fn or (
        lambda: _ambeo_set(ambeo_ip, "espresso:audioInput", {"type": "string_", "string_": "hdmi_tv"})
        if ambeo_ip
        else None
    )

    # Stage 1: Lightweight HDMI-CEC / Ambeo eARC input nudge (zero TV reboot)
    if strategy in ("auto", "audio_toggle"):
        if dry_run:
            _log_step("stage1_audio_toggle", "dry_run", "Would nudge Ambeo TV/eARC input & TV HDMI-CEC volume/mute")
        else:
            if ambeo_ip:
                try:
                    do_ambeo_tv()
                    _log_step("stage1_ambeo_select_earc", "ok", f"Requested HDMI eARC input on Ambeo ({ambeo_ip})")
                except Exception as exc:
                    _log_step("stage1_ambeo_select_earc", "warn", str(exc))
            try:
                # Quick mute-unmute nudge wakes Samsung HDMI-CEC audio bus without leaving current app
                do_key("KEY_MUTE")
                sleep_fn(0.6)
                do_key("KEY_MUTE")
                _log_step("stage1_tv_cec_nudge", "ok", "Sent HDMI-CEC mute/unmute nudge to Samsung Q80T")
            except Exception as exc:
                _log_step("stage1_tv_cec_nudge", "warn", str(exc))
            sleep_fn(2.0)

        mid = diag()
        _log_step("post_stage1_diagnose", "ok" if mid["healthy"] else "still_failing", mid["failure_stage"])
        if mid["healthy"] or strategy == "audio_toggle":
            return {
                "ok": bool(mid["healthy"]) or dry_run,
                "dry_run": dry_run,
                "strategy": strategy,
                "stage_used": "audio_toggle",
                "before": before,
                "after": mid,
                "steps": steps,
                "elapsed_sec": round(time.monotonic() - t_start, 2),
            }

    # Stage 2: Full Samsung Tizen Soft Reboot (3.5s KEY_POWER hold) + recovery verification
    if dry_run:
        _log_step(
            "stage2_soft_reboot",
            "dry_run",
            f"Would hold KEY_POWER for {hold_seconds}s on {tv_ip} and verify TV + DLNA + Ambeo recovery",
        )
        after = diag()
        return {
            "ok": True,
            "dry_run": True,
            "strategy": strategy,
            "stage_used": "soft_reboot",
            "before": before,
            "after": after,
            "steps": steps,
            "elapsed_sec": round(time.monotonic() - t_start, 2),
        }

    try:
        do_reboot()
        _log_step("stage2_soft_reboot", "sent", f"KEY_POWER held {hold_seconds}s on {tv_ip}")
    except Exception as exc:
        _log_step("stage2_soft_reboot", "failed", str(exc))
        return {
            "ok": False,
            "dry_run": False,
            "strategy": strategy,
            "stage_used": "soft_reboot",
            "before": before,
            "after": diag(),
            "steps": steps,
            "error": str(exc),
            "elapsed_sec": round(time.monotonic() - t_start, 2),
        }

    # Poll for recovery (up to ~35s)
    after = before
    for attempt in range(1, 13):
        sleep_fn(3.0)
        after = diag()
        if after["healthy"]:
            _log_step("stage2_verify_recovery", "recovered", f"Healthy on poll #{attempt}")
            break
    else:
        _log_step("stage2_verify_recovery", "timeout", f"Still at stage={after['failure_stage']}")

    return {
        "ok": bool(after["healthy"]),
        "dry_run": False,
        "strategy": strategy,
        "stage_used": "soft_reboot",
        "before": before,
        "after": after,
        "steps": steps,
        "elapsed_sec": round(time.monotonic() - t_start, 2),
    }
