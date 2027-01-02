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
import threading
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


def _ambeo_get(ambeo_ip: str, path: str, roles: str = "value", timeout: float = 3.0) -> Any:
    qs = urllib.parse.urlencode({"path": path, "roles": roles})
    url = f"http://{ambeo_ip}/api/getData?{qs}"
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def _ambeo_set(
    ambeo_ip: str,
    path: str,
    value: Optional[Dict[str, Any]] = None,
    roles: str = "activate",
    timeout: float = 4.0,
) -> Any:
    payload = {} if value is None else value
    qs = urllib.parse.urlencode({"path": path, "roles": roles, "value": json.dumps(payload)})
    url = f"http://{ambeo_ip}/api/setData?{qs}"
    req = urllib.request.Request(url, headers={"Accept": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def restart_ambeo_soundbar(ambeo_ip: str, timeout: float = 5.0) -> Dict[str, Any]:
    """Trigger an official software restart of the Sennheiser AMBEO Soundbar Plus over LAN."""
    ip = (ambeo_ip or "").strip()
    if not ip:
        raise ValueError("AMBEO Soundbar IP is not configured")
    resp = _ambeo_set(ip, "ui:/settings/system/settings/restart", {}, roles="activate", timeout=timeout)
    earc_logger.info("Sent Restart Soundbar command to AMBEO (%s)", ip)
    return {"ok": True, "ip": ip, "action": "restart", "response": resp}


def get_ambeo_calibration_status(ambeo_ip: str, timeout: float = 3.0) -> Dict[str, Any]:
    """Read AMBEO room calibration status, progress (0-100), calibrated EQ state, and last date."""
    ip = (ambeo_ip or "").strip()
    if not ip:
        return {"configured": False, "status": "unconfigured", "progress": 0}
    status_raw = _ambeo_get(ip, "popcorn:calibration/status", roles="@all", timeout=timeout)
    prog_raw = _ambeo_get(ip, "popcorn:calibration/progress", roles="@all", timeout=timeout)
    eq_raw = _ambeo_get(ip, "settings:/popcorn/calibration/calibrationEqualizer", roles="@all", timeout=timeout)
    last_raw = _ambeo_get(ip, "settings:/popcorn/calibration/lastCalib", roles="@all", timeout=timeout)

    status_val = (status_raw.get("value") or {}).get("popcornCalibrationStatus", "unknown") if isinstance(status_raw, dict) else "unknown"
    prog_val = int((prog_raw.get("value") or {}).get("i32_", 0)) if isinstance(prog_raw, dict) else 0
    eq_enabled = bool((eq_raw.get("value") or {}).get("bool_", False)) if isinstance(eq_raw, dict) else False

    last_date = ""
    if isinstance(last_raw, dict):
        dt = ((last_raw.get("value") or {}).get("dateTime") or {}).get("tzTime") or {}
        if dt.get("year"):
            last_date = f"{dt['year']:04d}-{dt.get('month', 1):02d}-{dt.get('day', 1):02d} {dt.get('hour', 0):02d}:{dt.get('minute', 0):02d}"

    return {
        "configured": True,
        "ip": ip,
        "status": str(status_val),
        "progress": prog_val,
        "calibrated_eq_enabled": eq_enabled,
        "last_calibration": last_date,
    }


def control_ambeo_calibration(
    ambeo_ip: str,
    action: str = "start",  # "start" | "stop"
    timeout: float = 5.0,
) -> Dict[str, Any]:
    """Start or stop Sennheiser AMBEO Soundbar room calibration via local REST API."""
    ip = (ambeo_ip or "").strip()
    if not ip:
        raise ValueError("AMBEO Soundbar IP is not configured")
    act = action.strip().lower()
    if act not in ("start", "stop"):
        raise ValueError("action must be 'start' or 'stop'")
    resp = _ambeo_set(
        ip,
        "popcorn:calibration/control",
        {"type": "popcornCalibrationControl", "popcornCalibrationControl": act},
        roles="activate",
        timeout=timeout,
    )
    earc_logger.info("Sent calibration '%s' command to AMBEO (%s)", act, ip)
    return {"ok": True, "ip": ip, "action": act, "response": resp}


def select_ambeo_earc_input(ambeo_ip: str, timeout: float = 4.0) -> Dict[str, Any]:
    """Request HDMI eARC ('hdmiarc') input on Sennheiser AMBEO Soundbar Plus."""
    ip = (ambeo_ip or "").strip()
    if not ip:
        raise ValueError("AMBEO Soundbar IP is not configured")
    last_exc: Optional[Exception] = None
    attempts = (
        ("popcorn:inputChange/selected", {"type": "popcornInputId", "popcornInputId": "hdmiarc"}, "value"),
        ("popcorn:inputChange/selected", {"type": "popcornInputId", "popcornInputId": "hdmiarc"}, "activate"),
        ("espresso:audioInput", {"type": "string_", "string_": "hdmi_tv"}, "activate"),
    )
    for path, val, role in attempts:
        try:
            resp = _ambeo_set(ip, path, val, roles=role, timeout=timeout)
            earc_logger.info("Requested HDMI eARC input on AMBEO (%s) via %s", ip, path)
            return {"ok": True, "ip": ip, "path": path, "response": resp}
        except Exception as exc:
            last_exc = exc
    raise RuntimeError(f"Failed to select AMBEO eARC input: {last_exc}")


def gentle_wake_ambeo_earc(
    ambeo_ip: str,
    tv_ip: str = "",
    timeout: float = 3.0,
) -> Dict[str, Any]:
    """Non-intrusive eARC handshake refresh (zero TV/soundbar reboot, zero picture interruption).

    Polls Ambeo audio/system endpoints + TV REST/RenderingControl and re-asserts the
    `hdmiarc` input on the AMBEO Soundbar Plus if still receiving 0 channels.
    """
    ip = (ambeo_ip or "").strip()
    actions: List[str] = []
    if ip:
        for path in (
            "player:player/data",
            "settings:/mediaPlayer/mute",
            "popcorn:inputChange/selected",
        ):
            try:
                _ambeo_get(ip, path, roles="@all", timeout=timeout)
            except Exception:
                pass
        actions.append("ambeo_refresh_poll")
    if tv_ip:
        try:
            probe_tv_rest(tv_ip, timeout=timeout)
            probe_tv_dlna_audio(tv_ip, timeout=timeout)
            actions.append("tv_audio_poll")
        except Exception:
            pass
    if ip:
        try:
            select_ambeo_earc_input(ip, timeout=timeout)
            actions.append("ambeo_select_hdmiarc")
        except Exception as exc:
            actions.append(f"ambeo_select_warn:{exc}")
    return {"ok": True, "actions": actions}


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
        service_id = ""
        selected_input = ""
        audio_channels: Optional[int] = None
        sample_frequency: Optional[int] = None
        audio_codec = ""
        if isinstance(player, list) and player:
            p0 = player[0]
            if isinstance(p0, dict):
                val = p0.get("value") or p0
                state = str(val.get("state") or "")
                track = val.get("trackRoles") or {}
                media_roles = val.get("mediaRoles") or {}
                active_input = str(track.get("title") or media_roles.get("title") or "")
                meta = (
                    ((track.get("mediaData") or {}).get("metaData") or {})
                    or ((media_roles.get("mediaData") or {}).get("metaData") or {})
                )
                service_id = str(meta.get("serviceID") or meta.get("serviceId") or "")
                resources = ((track.get("mediaData") or {}).get("resources") or [])
                if isinstance(resources, list) and resources and isinstance(resources[0], dict):
                    res0 = resources[0]
                    if "nrAudioChannels" in res0:
                        try:
                            audio_channels = int(res0.get("nrAudioChannels") or 0)
                        except (TypeError, ValueError):
                            audio_channels = 0
                    if "sampleFrequency" in res0:
                        try:
                            sample_frequency = int(res0.get("sampleFrequency") or 0)
                        except (TypeError, ValueError):
                            sample_frequency = 0
                    audio_codec = str(res0.get("codec") or "")
        try:
            sel_data = _ambeo_get(ip, "popcorn:inputChange/selected", timeout=timeout)
            sel_item = sel_data[0] if isinstance(sel_data, list) and sel_data else sel_data
            if isinstance(sel_item, dict):
                sel_val = sel_item.get("value") if isinstance(sel_item.get("value"), dict) else sel_item
                selected_input = str(
                    sel_val.get("popcornInputId")
                    or sel_val.get("string_")
                    or sel_val.get("id")
                    or sel_val.get("title")
                    or ""
                )
        except Exception:
            pass

        if not active_input:
            active_input = selected_input or service_id

        vol_data = None
        try:
            vol_data = _ambeo_get(ip, "player:volume", timeout=timeout)
        except Exception:
            pass
        vol_val = None
        if isinstance(vol_data, list) and vol_data and isinstance(vol_data[0], dict):
            vol_val = vol_data[0].get("i32_")

        muted = False
        try:
            mute_data = _ambeo_get(ip, "settings:/mediaPlayer/mute", timeout=timeout)
            if isinstance(mute_data, list) and mute_data and isinstance(mute_data[0], dict):
                muted = bool(mute_data[0].get("bool_", False))
        except Exception:
            pass

        # Check whether active input indicates HDMI/eARC/TV.
        # Guard against Spotify Connect / Cast / AirPlay / Bluetooth and empty active_input
        # (never default to True when unknown, to avoid stealing input during background music).
        _EARC_KEYS = ("earc", "arc", "hdmi", "tv")
        _STREAMING_KEYS = ("spotify", "cast", "airplay", "bluetooth", "tidal", "alexa", "chromecast")
        svc_low = service_id.lower().strip()
        sel_low = selected_input.lower().strip()
        inp_low = active_input.lower().strip()
        if svc_low and any(k in svc_low for k in _STREAMING_KEYS):
            is_earc = False
        elif sel_low:
            is_earc = any(k in sel_low for k in _EARC_KEYS) and not any(k in sel_low for k in _STREAMING_KEYS)
        elif inp_low:
            is_earc = any(k in inp_low for k in _EARC_KEYS) and not any(k in inp_low for k in _STREAMING_KEYS)
        else:
            is_earc = False

        has_audio_signal: Optional[bool] = None
        if audio_channels is not None or sample_frequency is not None:
            has_audio_signal = bool((audio_channels or 0) > 0 or (sample_frequency or 0) > 0 or bool(audio_codec))

        details: Dict[str, Any] = {
            "configured": True,
            "ip": ip,
            "state": state,
            "active_input": active_input,
            "is_earc_input": is_earc,
            "volume": vol_val,
            "muted": muted,
        }
        if selected_input:
            details["selected_input"] = selected_input
        if service_id:
            details["service_id"] = service_id
        if audio_channels is not None:
            details["audio_channels"] = audio_channels
        if sample_frequency is not None:
            details["sample_frequency"] = sample_frequency
        if audio_codec:
            details["audio_codec"] = audio_codec
        if has_audio_signal is not None:
            details["has_audio_signal"] = has_audio_signal

        return ProbeResult(
            name="ambeo_soundbar",
            ok=True,
            latency_ms=round((time.monotonic() - t0) * 1000.0, 1),
            details=details,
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
    elif (
        ambeo_configured
        and ambeo_res.ok
        and ambeo_res.details.get("is_earc_input", True)
        and ambeo_res.details.get("has_audio_signal") is False
        and not ambeo_res.details.get("muted", False)
    ):
        stage = "earc_no_audio_signal"
        healthy = False
        recommendation = (
            "ה-Ambeo דלוק על HDMI-eARC אך לא מקבל אות שמע מהטלוויזיה (0 ערוצים / 0Hz) — "
            "מומלץ לרענן את חיבור ה-HDMI-eARC (או לבדוק פלט שמע בטלוויזיה / PS)."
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
    strategy: str = "auto",  # "auto" | "audio_toggle" | "ambeo_reboot" | "soft_reboot"
    token_file: Optional[str] = None,
    hold_seconds: float = 3.5,
    dry_run: bool = False,
    diagnose_fn: Optional[Callable[[], Dict[str, Any]]] = None,
    send_key_fn: Optional[Callable[[str], bool]] = None,
    soft_reboot_fn: Optional[Callable[[], Dict[str, Any]]] = None,
    ambeo_select_tv_fn: Optional[Callable[[], Any]] = None,
    ambeo_reboot_fn: Optional[Callable[[], Dict[str, Any]]] = None,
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
        lambda: select_ambeo_earc_input(ambeo_ip)
        if ambeo_ip
        else None
    )
    do_ambeo_reboot = ambeo_reboot_fn or (
        lambda: restart_ambeo_soundbar(ambeo_ip=ambeo_ip)
        if ambeo_ip
        else {"ok": False, "error": "AMBEO IP not configured"}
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

    # Stage 1.5: Restart Sennheiser AMBEO Soundbar Plus (often resolves eARC/audio hangs without rebooting TV)
    if strategy == "ambeo_reboot" or (
        strategy == "auto"
        and ambeo_ip
        and before.get("failure_stage") in ("ambeo_wrong_input", "audio_output_desync", "ambeo_unreachable", "earc_no_audio_signal")
    ):
        if dry_run:
            _log_step(
                "stage1b_ambeo_reboot",
                "dry_run",
                f"Would send Restart Soundbar to AMBEO ({ambeo_ip}) and poll recovery",
            )
            after_ambeo = diag()
            if strategy == "ambeo_reboot" or after_ambeo["healthy"]:
                return {
                    "ok": True,
                    "dry_run": True,
                    "strategy": strategy,
                    "stage_used": "ambeo_reboot",
                    "before": before,
                    "after": after_ambeo,
                    "steps": steps,
                    "elapsed_sec": round(time.monotonic() - t_start, 2),
                }
        else:
            try:
                do_ambeo_reboot()
                _log_step("stage1b_ambeo_reboot", "sent", f"Restart command sent to AMBEO ({ambeo_ip})")
            except Exception as exc:
                _log_step("stage1b_ambeo_reboot", "failed", str(exc))
                if strategy == "ambeo_reboot":
                    return {
                        "ok": False,
                        "dry_run": False,
                        "strategy": strategy,
                        "stage_used": "ambeo_reboot",
                        "before": before,
                        "after": diag(),
                        "steps": steps,
                        "error": str(exc),
                        "elapsed_sec": round(time.monotonic() - t_start, 2),
                    }
            else:
                after_ambeo = before
                # Give soundbar ~10s to go down & reboot, then poll up to ~40s
                sleep_fn(8.0)
                for attempt in range(1, 12):
                    sleep_fn(3.0)
                    after_ambeo = diag()
                    if after_ambeo["healthy"]:
                        _log_step("stage1b_verify_recovery", "recovered", f"Healthy on poll #{attempt}")
                        break
                else:
                    _log_step("stage1b_verify_recovery", "timeout", f"Still at stage={after_ambeo['failure_stage']}")
                if after_ambeo["healthy"] or strategy == "ambeo_reboot":
                    return {
                        "ok": bool(after_ambeo["healthy"]),
                        "dry_run": False,
                        "strategy": strategy,
                        "stage_used": "ambeo_reboot",
                        "before": before,
                        "after": after_ambeo,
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


class EarcAutoHealWatchdog:
    """Lightweight background watchdog that detects silent eARC drops and gently nudges AMBEO.

    Safety guarantees:
    - Never reboots the TV or soundbar and never sends KEY_MUTE (zero picture/game interruption).
    - Requires 2 consecutive `earc_no_audio_signal` polls while the TV is awake and soundbar unmuted.
    - Enforces a 10-minute cooldown between automatic nudges so silent idle menus are not spammed.
    """

    def __init__(
        self,
        get_tv_ip: Callable[[], str],
        get_ambeo_ip: Callable[[], str],
        poll_interval_sec: float = 30.0,
        confirm_polls: int = 2,
        cooldown_sec: float = 600.0,
        diagnose_fn: Optional[Callable[[str, str], Dict[str, Any]]] = None,
        heal_fn: Optional[Callable[[str, str], Dict[str, Any]]] = None,
        sleep_fn: Callable[[float], None] = time.sleep,
        clock_fn: Callable[[], float] = time.monotonic,
    ) -> None:
        self._get_tv_ip = get_tv_ip
        self._get_ambeo_ip = get_ambeo_ip
        self.poll_interval_sec = max(5.0, float(poll_interval_sec))
        self.confirm_polls = max(1, int(confirm_polls))
        self.cooldown_sec = max(30.0, float(cooldown_sec))
        self._diagnose_fn = diagnose_fn or (lambda tv, amb: diagnose_earc_health(tv_ip=tv, ambeo_ip=amb))
        self._heal_fn = heal_fn or (lambda amb, tv: gentle_wake_ambeo_earc(ambeo_ip=amb, tv_ip=tv))
        self._sleep = sleep_fn
        self._clock = clock_fn

        self._lock = threading.RLock()
        self._stop_ev = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._enabled: bool = True
        self._consecutive_no_signal: int = 0
        self._last_heal_mono: float = -1e9
        self._heal_attempts: int = 0
        self._heal_successes: int = 0
        self._last_check_ts: str = ""
        self._last_heal_ts: str = ""
        self._last_stage: str = "unknown"
        self._last_result: Dict[str, Any] = {}

    def start(self) -> None:
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop_ev.clear()
            self._thread = threading.Thread(target=self._loop, name="earc-watchdog", daemon=True)
            self._thread.start()
            earc_logger.info("Started eARC Auto-Heal Watchdog (interval=%.0fs)", self.poll_interval_sec)

    def stop(self) -> None:
        self._stop_ev.set()
        with self._lock:
            t = self._thread
            self._thread = None
        if t is not None and t.is_alive():
            t.join(timeout=2.0)

    def set_enabled(self, enabled: bool) -> None:
        with self._lock:
            self._enabled = bool(enabled)
            if not self._enabled:
                self._consecutive_no_signal = 0

    def get_status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "running": bool(self._thread is not None and self._thread.is_alive()),
                "enabled": self._enabled,
                "poll_interval_sec": self.poll_interval_sec,
                "confirm_polls": self.confirm_polls,
                "cooldown_sec": self.cooldown_sec,
                "consecutive_no_signal": self._consecutive_no_signal,
                "heal_attempts": self._heal_attempts,
                "heal_successes": self._heal_successes,
                "last_check_at": self._last_check_ts,
                "last_heal_at": self._last_heal_ts,
                "last_stage": self._last_stage,
                "last_result": dict(self._last_result),
            }

    def tick(self) -> Dict[str, Any]:
        """Run one diagnostic cycle and perform a gentle auto-heal if eARC audio signal is stuck at 0."""
        with self._lock:
            if not self._enabled:
                return {"action": "disabled"}

        tv_ip = (self._get_tv_ip() or "").strip()
        ambeo_ip = (self._get_ambeo_ip() or "").strip()
        if not tv_ip or not ambeo_ip:
            return {"action": "unconfigured"}

        report = self._diagnose_fn(tv_ip, ambeo_ip)
        stage = str(report.get("failure_stage") or "unknown")
        now_ts = time.strftime("%Y-%m-%d %H:%M:%S")
        now_mono = self._clock()

        with self._lock:
            self._last_check_ts = now_ts
            self._last_stage = stage
            if stage != "earc_no_audio_signal":
                self._consecutive_no_signal = 0
                return {"action": "noop", "stage": stage}

            self._consecutive_no_signal += 1
            streak = self._consecutive_no_signal
            since_last = now_mono - self._last_heal_mono
            if streak < self.confirm_polls:
                return {"action": "observing", "stage": stage, "streak": streak}
            if since_last < self.cooldown_sec:
                return {"action": "cooldown", "stage": stage, "remaining_sec": round(self.cooldown_sec - since_last, 1)}

            self._last_heal_mono = now_mono
            self._heal_attempts += 1
            self._last_heal_ts = now_ts

        earc_logger.warning(
            "[eARC watchdog] Sustained earc_no_audio_signal (streak=%d) — running gentle AMBEO eARC wake...",
            streak,
        )
        heal_res = self._heal_fn(ambeo_ip, tv_ip)
        self._sleep(4.0)
        after = self._diagnose_fn(tv_ip, ambeo_ip)
        recovered = bool(after.get("healthy"))
        after_stage = str(after.get("failure_stage") or "unknown")
        ambeo_det = ((after.get("probes") or {}).get("ambeo_soundbar") or {}).get("details") or {}

        with self._lock:
            if recovered:
                self._heal_successes += 1
                self._consecutive_no_signal = 0
            self._last_stage = after_stage
            self._last_result = {
                "timestamp": now_ts,
                "recovered": recovered,
                "after_stage": after_stage,
                "audio_codec": ambeo_det.get("audio_codec", ""),
                "audio_channels": ambeo_det.get("audio_channels", 0),
                "sample_frequency": ambeo_det.get("sample_frequency", 0),
                "actions": heal_res.get("actions", []),
            }
        earc_logger.info(
            "[eARC watchdog] Auto-heal finished: recovered=%s stage=%s codec=%s ch=%s hz=%s",
            recovered,
            after_stage,
            ambeo_det.get("audio_codec", ""),
            ambeo_det.get("audio_channels", 0),
            ambeo_det.get("sample_frequency", 0),
        )
        return {"action": "healed" if recovered else "attempted", "recovered": recovered, "after_stage": after_stage}

    def _loop(self) -> None:
        # Short initial delay so Uvicorn finishes binding before first probe
        if self._stop_ev.wait(5.0):
            return
        while not self._stop_ev.is_set():
            try:
                self.tick()
            except Exception as exc:
                earc_logger.warning("[eARC watchdog] tick error: %s", exc)
            if self._stop_ev.wait(self.poll_interval_sec):
                break
