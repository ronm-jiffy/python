"""Configuration loader reading from project-root .env and environment variables."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

PROJECT_ROOT = Path(__file__).resolve().parents[2]
ENV_FILE = PROJECT_ROOT / ".env"

if ENV_FILE.exists():
    load_dotenv(ENV_FILE, override=False, encoding="utf-8")


@dataclass(frozen=True)
class Settings:
    host: str
    port: int
    rcon_port: int
    rcon_password: str
    rcon_via_ssh: bool
    allow_dangerous_rcon: bool
    bot_username: str
    primary_player: str
    player_aliases: dict[str, str]
    ssh_host: str
    remote_dir: str
    max_fill_blocks: int = 32768


def _parse_bool(val: str | None, default: bool) -> bool:
    if val is None or val == "":
        return default
    return val.strip().lower() in {"1", "true", "yes", "on"}


def _parse_aliases(raw: str) -> dict[str, str]:
    aliases: dict[str, str] = {}
    for pair in raw.split(","):
        pair = pair.strip()
        if ":" not in pair:
            continue
        k, v = pair.split(":", 1)
        k, v = k.strip().lower(), v.strip()
        if k and v:
            aliases[k] = v
    return aliases


def get_settings() -> Settings:
    return Settings(
        host=os.getenv("MINECRAFT_HOST", "10.0.1.238"),
        port=int(os.getenv("MINECRAFT_PORT", "25565")),
        rcon_port=int(os.getenv("MINECRAFT_RCON_PORT", "25575")),
        rcon_password=os.getenv("MINECRAFT_RCON_PASSWORD", ""),
        rcon_via_ssh=_parse_bool(os.getenv("RCON_VIA_SSH"), True),
        allow_dangerous_rcon=_parse_bool(os.getenv("ALLOW_DANGEROUS_RCON"), False),
        bot_username=os.getenv("BOT_USERNAME", "BatyahBot"),
        primary_player=os.getenv("PRIMARY_PLAYER", "").strip(),
        player_aliases=_parse_aliases(os.getenv("PLAYER_ALIASES", "")),
        ssh_host=os.getenv("SSH_HOST", "batyah-server"),
        remote_dir=os.getenv("REMOTE_DIR", "/home/misgav/projects/minecraft-mcp"),
        max_fill_blocks=int(os.getenv("MAX_FILL_BLOCKS", "32768")),
    )
