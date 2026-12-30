"""Samsung Smart TV REST API (port 8001) and WebSocket control (port 8002)."""

from __future__ import annotations

import json
import socket
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Optional

DEFAULT_TV_TOKEN_FILE = str(Path(__file__).resolve().parent / "data" / "tv_token.txt")


def wake_on_lan(
    mac_address: str,
    broadcast_ips: tuple[str, ...] = ("255.255.255.255",),
    ports: tuple[int, ...] = (9, 7),
    repeat: int = 3,
    tv_ip: Optional[str] = None,
) -> None:
    """Send a Wake-on-LAN magic packet to power on the TV."""
    cleaned = mac_address.replace(":", "").replace("-", "").replace(".", "").strip()
    if len(cleaned) != 12:
        raise ValueError(f"Invalid MAC address: {mac_address}")
    mac_bytes = bytes.fromhex(cleaned)
    magic_packet = b"\xff" * 6 + mac_bytes * 16

    targets = list(broadcast_ips)
    if tv_ip:
        parts = tv_ip.strip().split(".")
        if len(parts) == 4 and all(p.isdigit() for p in parts):
            subnet_brd = f"{parts[0]}.{parts[1]}.{parts[2]}.255"
            if subnet_brd not in targets:
                targets.insert(0, subnet_brd)

    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
        for _ in range(repeat):
            for ip in targets:
                for port in ports:
                    try:
                        sock.sendto(magic_packet, (ip, port))
                    except OSError:
                        pass


@dataclass
class TVInfo:
    name: str
    model_name: str
    os_name: str
    wifi_mac: str
    raw: dict


def parse_tv_info(payload: dict) -> TVInfo:
    device = payload.get("device", {}) if isinstance(payload, dict) else {}
    return TVInfo(
        name=device.get("name", ""),
        model_name=device.get("modelName", ""),
        os_name=device.get("OS", ""),
        wifi_mac=device.get("wifiMac", ""),
        raw=payload,
    )


def get_tv_info(tv_ip: str, port: int = 8001, timeout: float = 5.0) -> TVInfo:
    """Query http://<tv_ip>:8001/api/v2/ to verify connectivity and model details."""
    url = f"http://{tv_ip}:{port}/api/v2/"
    with urllib.request.urlopen(url, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    return parse_tv_info(data)


def send_remote_key(
    tv_ip: str,
    key: str,
    port: int = 8002,
    token_file: Optional[str] = None,
    timeout: float = 10.0,
) -> bool:
    """Send a remote key via samsungtvws if installed. Returns True on success."""
    try:
        from samsungtvws import SamsungTVWS  # type: ignore
    except ImportError:
        return False

    tok_path = token_file or DEFAULT_TV_TOKEN_FILE
    Path(tok_path).parent.mkdir(parents=True, exist_ok=True)
    tv = SamsungTVWS(
        host=tv_ip,
        port=port,
        token_file=tok_path,
        timeout=timeout,
        name="smart-media",
    )
    tv.send_key(key)
    try:
        tv.close()
    except Exception:
        pass
    return True


def power_off_tv(
    tv_ip: str,
    port: int = 8002,
    token_file: Optional[str] = None,
    timeout: float = 12.0,
) -> dict:
    """Turn off the Samsung Smart TV cleanly via a short KEY_POWER WebSocket command."""
    try:
        from samsungtvws import SamsungTVWS  # type: ignore
    except ImportError as exc:
        raise RuntimeError(
            "samsungtvws is not installed. Run inside the smart-media virtualenv."
        ) from exc

    tok_path = token_file or DEFAULT_TV_TOKEN_FILE
    Path(tok_path).parent.mkdir(parents=True, exist_ok=True)
    tv = SamsungTVWS(
        host=tv_ip,
        port=port,
        token_file=tok_path,
        timeout=timeout,
        name="smart-media",
    )
    try:
        tv.send_key("KEY_POWER")
    finally:
        try:
            tv.close()
        except Exception:
            pass

    return {
        "ok": True,
        "action": "power_off",
        "tv_ip": tv_ip,
        "message": "Power Off sent (KEY_POWER). Samsung TV is turning off.",
    }


def soft_reboot_tv(
    tv_ip: str,
    port: int = 8002,
    token_file: Optional[str] = None,
    hold_seconds: float = 3.5,
    timeout: float = 15.0,
) -> dict:
    """Perform a Tizen Soft Reboot (hold KEY_POWER) to recover HDMI-eARC audio dropouts.

    A long press on KEY_POWER (~3.5s) forces Samsung QLED Tizen TVs (e.g. QE65Q80T)
    to execute a full OS cold reboot rather than Instant-On standby, resetting the
    HDMI-eARC handshake with the Sennheiser Ambeo Soundbar Plus.
    """
    try:
        from samsungtvws import SamsungTVWS  # type: ignore
    except ImportError as exc:
        raise RuntimeError(
            "samsungtvws is not installed. Run inside the smart-media virtualenv."
        ) from exc

    tok_path = token_file or DEFAULT_TV_TOKEN_FILE
    Path(tok_path).parent.mkdir(parents=True, exist_ok=True)
    tv = SamsungTVWS(
        host=tv_ip,
        port=port,
        token_file=tok_path,
        timeout=timeout,
        name="smart-media",
    )
    if hasattr(tv, "hold_key"):
        tv.hold_key("KEY_POWER", seconds=hold_seconds)
    else:
        # Fallback using raw Samsung WebSocket Press + Release commands
        import time

        tv.open()
        try:
            tv._ws_send(
                {
                    "method": "ms.remote.control",
                    "params": {
                        "Cmd": "Press",
                        "DataOfCmd": "KEY_POWER",
                        "Option": "false",
                        "TypeOfRemote": "SendRemoteKey",
                    },
                }
            )
            time.sleep(hold_seconds)
            tv._ws_send(
                {
                    "method": "ms.remote.control",
                    "params": {
                        "Cmd": "Release",
                        "DataOfCmd": "KEY_POWER",
                        "Option": "false",
                        "TypeOfRemote": "SendRemoteKey",
                    },
                }
            )
        finally:
            try:
                tv.close()
            except Exception:
                pass

    return {
        "ok": True,
        "action": "soft_reboot",
        "tv_ip": tv_ip,
        "hold_seconds": hold_seconds,
        "message": "Soft Reboot sent (KEY_POWER hold). TV will reboot Tizen and reset HDMI-eARC.",
    }
