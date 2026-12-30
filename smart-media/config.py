"""Configuration for the smart-media Phase 1 POC."""

from dataclasses import dataclass
import os
from pathlib import Path

_DEFAULT_TOKEN_PATH = str(Path(__file__).resolve().parent / "data" / "tv_token.txt")


@dataclass
class Config:
    tv_ip: str = os.getenv("SMART_MEDIA_TV_IP", "10.0.1.197")
    tv_mac: str = os.getenv("SMART_MEDIA_TV_MAC", "4C-C9-5E-F6-B6-C1")
    tv_ws_port: int = int(os.getenv("SMART_MEDIA_TV_WS_PORT", "8002"))
    tv_api_port: int = int(os.getenv("SMART_MEDIA_TV_API_PORT", "8001"))
    tv_token_file: str = os.getenv("SMART_MEDIA_TV_TOKEN_FILE", _DEFAULT_TOKEN_PATH)
    server_host: str = os.getenv("SMART_MEDIA_SERVER_HOST", "0.0.0.0")
    server_port: int = int(os.getenv("SMART_MEDIA_SERVER_PORT", "8765"))
    advertised_host: str = os.getenv("SMART_MEDIA_ADVERTISED_HOST", "10.0.1.238")
    ssdp_timeout: float = float(os.getenv("SMART_MEDIA_SSDP_TIMEOUT", "3.0"))
    torrserver_url: str = os.getenv("SMART_MEDIA_TORRSERVER_URL", "http://127.0.0.1:8090")
    prowlarr_url: str = os.getenv("SMART_MEDIA_PROWLARR_URL", "")
    prowlarr_api_key: str = os.getenv("SMART_MEDIA_PROWLARR_API_KEY", "")
    opensubtitles_api_key: str = os.getenv("OPENSUBTITLES_API_KEY", "")
    ambeo_ip: str = os.getenv("SMART_MEDIA_AMBEO_IP", "")
    notify_webhook_url: str = os.getenv("SMART_MEDIA_NOTIFY_WEBHOOK", "")
