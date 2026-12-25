"""Hardened local Python FastMCP server for controlling the home Minecraft server via RCON."""

from __future__ import annotations

import asyncio
import re
import subprocess
from typing import Literal

try:
    from mcp.server.mcpserver import MCPServer as FastMCP
except ImportError:
    from mcp.server.fastmcp import FastMCP  # type: ignore[no-redef]

from minecraft_mcp.config import ENV_FILE, Settings, get_settings
from minecraft_mcp.rcon_client import AsyncRconClient

mcp = FastMCP("minecraft-rcon")

# Strict identifier patterns preventing command/argument injection
_ID_RE = re.compile(r"^[a-z0-9_.:/\[\]=,-]{1,128}$")
_TIME_RE = re.compile(r"^(day|noon|night|midnight|[0-9]{1,8}[dst]?)$")
_SAFE_REMOTE_DIR_RE = re.compile(r"^[a-zA-Z0-9/_.-]{1,128}$")
_WORLD_NAME_RE = re.compile(r"^[a-zA-Z0-9_-]{1,32}$")
_SEED_RE = re.compile(r"^[a-zA-Z0-9_-]{0,64}$")
_COLOR_CODE_RE = re.compile(r"§.")
_CTRL_CHARS_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")

# Server administration / privilege-escalation commands blocked by default in run_command
_BLOCKED_COMMANDS = {
    "stop",
    "restart",
    "reload",
    "op",
    "deop",
    "whitelist",
    "ban",
    "ban-ip",
    "pardon",
    "pardon-ip",
    "kick",
    "save-off",
    "plugins",
    "pl",
    "paper",
    "spigot",
    "bukkit",
    "geyser",
    "floodgate",
    "lp",
    "luckperms",
    "spark",
    "timings",
    "datapack",
    "function",
    "forceload",
    "gamerule",
    "setidletimeout",
    "perf",
    "debug",
}


def _make_client(s: Settings) -> AsyncRconClient:
    return AsyncRconClient(
        s.host,
        s.rcon_port,
        s.rcon_password,
        ssh_host=s.ssh_host if s.rcon_via_ssh else None,
    )


def _sanitize_game_text(text: str, max_len: int = 2000) -> str:
    cleaned = _COLOR_CODE_RE.sub("", text)
    cleaned = _CTRL_CHARS_RE.sub("", cleaned)
    if len(cleaned) > max_len:
        cleaned = cleaned[:max_len] + "... [truncated]"
    return cleaned


def _fence_untrusted(label: str, text: str) -> str:
    safe = _sanitize_game_text(text)
    return f"<{label}>\n{safe}\n</{label}>"


def _validate_single_line(value: str, field_name: str, max_len: int = 256) -> str:
    if "\r" in value or "\n" in value or "\x00" in value:
        raise ValueError(f"Invalid {field_name}: control characters/newlines are not allowed.")
    trimmed = value.strip()
    if not trimmed or len(trimmed) > max_len:
        raise ValueError(f"Invalid {field_name}: must be 1..{max_len} characters.")
    return trimmed


def _validate_identifier(value: str, field_name: str) -> str:
    trimmed = _validate_single_line(value, field_name, max_len=128)
    if not _ID_RE.match(trimmed):
        raise ValueError(
            f"Invalid {field_name} '{trimmed}': only lowercase Minecraft identifiers/blockstates are allowed."
        )
    return trimmed


def _check_command_policy(cmd: str, s: Settings) -> str | None:
    """Reject dangerous admin commands and oversized /fill unless ALLOW_DANGEROUS_RCON=true."""
    if "\r" in cmd or "\n" in cmd or "\x00" in cmd:
        return "Refused: multi-line commands or null bytes are not allowed."
    clean = cmd.lstrip("/").strip()
    if not clean:
        return "Refused: empty command."
    if s.allow_dangerous_rcon:
        return None

    tokens = clean.split()
    root = tokens[0].lower()
    base = root.split(":")[-1]
    if base in _BLOCKED_COMMANDS:
        return (
            f"Refused: '{base}' is blocked by RCON safety policy "
            "(set ALLOW_DANGEROUS_RCON=true in .env to override)."
        )

    # Check chained commands inside `execute ... run <subcmd>`
    lower_tokens = [t.lower() for t in tokens]
    if base == "execute" and "run" in lower_tokens:
        run_idx = lower_tokens.index("run")
        if run_idx + 1 < len(lower_tokens):
            sub_base = lower_tokens[run_idx + 1].split(":")[-1]
            if sub_base in _BLOCKED_COMMANDS:
                return f"Refused: 'execute ... run {sub_base}' is blocked by RCON safety policy."
            if sub_base == "fill":
                return "Refused: use the fill_blocks tool so safety volume limits are enforced."

    if base == "fill":
        return "Refused: use the fill_blocks tool so safety volume limits are enforced."

    return None


async def _rcon(cmd: str) -> str:
    s = get_settings()
    async with _make_client(s) as client:
        return await client.command(cmd)


def _parse_online_players(list_output: str) -> list[str]:
    if ":" not in list_output:
        return []
    after_colon = list_output.split(":", 1)[1].strip()
    if not after_colon:
        return []
    return [p.strip() for p in after_colon.split(",") if p.strip()]


def _normalize_name(name: str) -> str:
    return name.strip().lstrip(".").lower()


async def _resolve_player(
    client: AsyncRconClient, requested: str, *, allow_bot: bool = True
) -> tuple[str | None, str | None]:
    s = get_settings()
    online = _parse_online_players(await client.command("list"))
    if not online:
        return None, "No players are currently online."

    humans = [p for p in online if p.lower() != s.bot_username.lower()]
    pool = online if allow_bot else humans

    target = requested.strip()
    if "\r" in target or "\n" in target or " " in target:
        return None, "Invalid player name."

    if not target or target.lower() in {"me", "self", "אני"}:
        if s.primary_player:
            target = s.primary_player
        elif len(humans) == 1:
            return humans[0], None
        else:
            return None, (
                f"Multiple players are online ({', '.join(humans)}), and PRIMARY_PLAYER is not set in .env. "
                "Specify the player's name explicitly."
            )

    if target.lower() in s.player_aliases:
        target = s.player_aliases[target.lower()]

    for p in pool:
        if p.lower() == target.lower():
            return p, None

    norm = _normalize_name(target)
    for p in pool:
        if _normalize_name(p) == norm:
            return p, None

    partials = [p for p in pool if norm in _normalize_name(p)]
    if len(partials) == 1:
        return partials[0], None
    if len(partials) > 1:
        return None, f"Ambiguous player name '{requested}'; matched: {', '.join(partials)}."

    return None, f"Player '{requested}' is not online. Online players: {', '.join(online)}"


@mcp.tool()
async def server_status() -> str:
    """Check Minecraft server reachability, online players, and current game time."""
    s = get_settings()
    transport = f"SSH tunnel ({s.ssh_host}->127.0.0.1:{s.rcon_port})" if s.rcon_via_ssh else f"TCP {s.host}:{s.rcon_port}"
    async with _make_client(s) as client:
        players = _sanitize_game_text(await client.command("list"))
        gametime = _sanitize_game_text(await client.command("time query gametime"))
    extra = f"\nPrimary player ('me'): {s.primary_player}" if s.primary_player else ""
    return (
        f"Server: {s.host}:{s.port} (RCON via {transport})\n"
        f"Players: {players}\n"
        f"Time: {gametime}{extra}"
    )


@mcp.tool()
async def list_players() -> str:
    """List all online players with exact usernames (including PS5 Floodgate '.' names and BatyahBot) and their XYZ positions."""
    s = get_settings()
    async with _make_client(s) as client:
        raw = _sanitize_game_text(await client.command("list"))
        names = _parse_online_players(raw)
        if not names:
            return raw
        lines = [raw]
        for name in names:
            pos = _sanitize_game_text(await client.command(f"data get entity {name} Pos"))
            dim = _sanitize_game_text(await client.command(f"data get entity {name} Dimension"))
            role = " [bot]" if name.lower() == s.bot_username.lower() else ""
            lines.append(f"- {name}{role}: {pos} | {dim}")
        if s.primary_player:
            lines.append(f"Configured PRIMARY_PLAYER ('me'): {s.primary_player}")
        return "\n".join(lines)


@mcp.tool()
async def get_player_position(player: str = "me") -> str:
    """Get a player's current XYZ coordinates and dimension. Supports 'me', aliases, and automatic PS5 Floodgate '.' prefix matching."""
    s = get_settings()
    async with _make_client(s) as client:
        resolved, err = await _resolve_player(client, player)
        if err or not resolved:
            return err or "Player not found."
        pos = _sanitize_game_text(await client.command(f"data get entity {resolved} Pos"))
        dim = _sanitize_game_text(await client.command(f"data get entity {resolved} Dimension"))
    return f"Player: {resolved}\nPosition: {pos}\nDimension: {dim}"


@mcp.tool()
async def run_command(command: str) -> str:
    """Execute a safe Minecraft command via RCON. Dangerous admin commands (op, stop, ban, whitelist, etc.) are blocked by default."""
    s = get_settings()
    err = _check_command_policy(command, s)
    if err:
        return err
    result = await _rcon(command)
    return _fence_untrusted("untrusted_game_output", result or "(command executed with no output)")


@mcp.tool()
async def set_block(
    x: int,
    y: int,
    z: int,
    block: str,
    mode: Literal["replace", "destroy", "keep"] = "replace",
) -> str:
    """Place a single block at (x, y, z). Example block: 'minecraft:oak_planks' or 'torch'."""
    safe_block = _validate_identifier(block, "block")
    return _sanitize_game_text(await _rcon(f"setblock {x} {y} {z} {safe_block} {mode}"))


@mcp.tool()
async def fill_blocks(
    x1: int,
    y1: int,
    z1: int,
    x2: int,
    y2: int,
    z2: int,
    block: str,
    mode: Literal["replace", "destroy", "hollow", "keep", "outline"] = "replace",
    replace_filter: str = "",
) -> str:
    """Fill a 3D region with blocks (enforces a safety volume cap to prevent accidents)."""
    s = get_settings()
    safe_block = _validate_identifier(block, "block")
    volume = (abs(x2 - x1) + 1) * (abs(y2 - y1) + 1) * (abs(z2 - z1) + 1)
    if volume > s.max_fill_blocks:
        return (
            f"Refused: volume {volume:,} exceeds safety limit of {s.max_fill_blocks:,} blocks. "
            "Split into smaller regions or run backup_world first."
        )
    cmd = f"fill {x1} {y1} {z1} {x2} {y2} {z2} {safe_block} {mode}"
    if mode == "replace" and replace_filter.strip():
        safe_filter = _validate_identifier(replace_filter, "replace_filter")
        cmd += f" {safe_filter}"
    return _sanitize_game_text(await _rcon(cmd))


@mcp.tool()
async def summon_entity(entity: str, x: float, y: float, z: float, nbt: str = "") -> str:
    """Summon an entity or mob at (x, y, z). Example: entity='minecraft:wolf'."""
    safe_entity = _validate_identifier(entity, "entity")
    cmd = f"summon {safe_entity} {x} {y} {z}"
    if nbt.strip():
        safe_nbt = _validate_single_line(nbt, "nbt", max_len=512)
        if not (safe_nbt.startswith("{") and safe_nbt.endswith("}")):
            return "Refused: nbt must be a single-line JSON/SNBT object wrapped in { ... }."
        cmd += f" {safe_nbt}"
    return _sanitize_game_text(await _rcon(cmd))


@mcp.tool()
async def give_item(player: str, item: str, count: int = 1) -> str:
    """Give items to a specific player (resolves 'me', aliases, and PS5 Floodgate '.' prefixes automatically)."""
    if count < 1 or count > 640:
        return "Refused: count must be between 1 and 640."
    safe_item = _validate_identifier(item, "item")
    s = get_settings()
    async with _make_client(s) as client:
        resolved, err = await _resolve_player(client, player)
        if err or not resolved:
            return err or "Player not found."
        return _sanitize_game_text(await client.command(f"give {resolved} {safe_item} {count}"))


@mcp.tool()
async def teleport_player(target: str, x: float, y: float, z: float) -> str:
    """Teleport a named player or BatyahBot to (x, y, z). Resolves 'me' and PS5 Floodgate '.' prefixes automatically."""
    s = get_settings()
    async with _make_client(s) as client:
        resolved, err = await _resolve_player(client, target)
        if err or not resolved:
            return err or "Player not found."
        return _sanitize_game_text(await client.command(f"tp {resolved} {x} {y} {z}"))


@mcp.tool()
async def teleport_bot_to_player(player: str = "me") -> str:
    """Teleport BatyahBot directly next to a specific named player (or 'me')."""
    s = get_settings()
    async with _make_client(s) as client:
        resolved, err = await _resolve_player(client, player, allow_bot=False)
        if err or not resolved:
            return err or "Player not found."
        return _sanitize_game_text(await client.command(f"tp {s.bot_username} {resolved}"))


@mcp.tool()
async def set_time(value: str) -> str:
    """Set Minecraft world time ('day', 'noon', 'night', 'midnight', or integer ticks)."""
    trimmed = _validate_single_line(value, "time", max_len=24).lower()
    if not _TIME_RE.match(trimmed):
        return "Refused: time must be 'day', 'noon', 'night', 'midnight', or integer ticks."
    return _sanitize_game_text(await _rcon(f"time set {trimmed}"))


@mcp.tool()
async def set_weather(
    weather: Literal["clear", "rain", "thunder"],
    duration_seconds: int | None = None,
) -> str:
    """Set world weather ('clear', 'rain', or 'thunder')."""
    cmd = f"weather {weather}"
    if duration_seconds is not None:
        if duration_seconds < 1 or duration_seconds > 1_000_000:
            return "Refused: duration_seconds must be between 1 and 1,000,000."
        cmd += f" {duration_seconds}"
    return _sanitize_game_text(await _rcon(cmd))


@mcp.tool()
async def say(message: str) -> str:
    """Broadcast a chat message visible in-game (including on your PS5 screen)."""
    clean = _validate_single_line(message, "message", max_len=256)
    return _sanitize_game_text(await _rcon(f"say {clean}"))


@mcp.tool()
async def backup_world(label: str = "") -> str:
    """Trigger a safe compressed world backup on batyah-server before major builds."""
    s = get_settings()
    if not _SAFE_REMOTE_DIR_RE.match(s.remote_dir):
        return "Refused: REMOTE_DIR contains disallowed characters."
    safe_label = re.sub(r"[^a-zA-Z0-9_-]", "", label)[:32]
    remote_cmd = f"bash {s.remote_dir}/backup.sh {safe_label}".strip()

    def _run_ssh() -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", s.ssh_host, remote_cmd],
            capture_output=True,
            text=True,
            timeout=120,
            check=False,
        )

    proc = await asyncio.to_thread(_run_ssh)
    if proc.returncode != 0:
        return f"Backup failed (exit {proc.returncode}): {proc.stderr.strip() or proc.stdout.strip()}"
    return proc.stdout.strip() or "Backup completed successfully."


def _read_env_map() -> dict[str, str]:
    values: dict[str, str] = {}
    if not ENV_FILE.exists():
        return values
    for raw in ENV_FILE.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        values[k.strip()] = v.strip()
    return values


def _update_env_file(updates: dict[str, str]) -> None:
    lines = ENV_FILE.read_text(encoding="utf-8").splitlines() if ENV_FILE.exists() else []
    remaining = dict(updates)
    new_lines: list[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            key = stripped.split("=", 1)[0].strip()
            if key in remaining:
                new_lines.append(f"{key}={remaining.pop(key)}")
                continue
        new_lines.append(line)
    for key, val in remaining.items():
        new_lines.append(f"{key}={val}")
    ENV_FILE.write_text("\n".join(new_lines) + "\n", encoding="utf-8", newline="\n")


@mcp.tool()
async def list_worlds() -> str:
    """List all saved Minecraft worlds on batyah-server and show which world/mode is currently active."""
    s = get_settings()
    if not _SAFE_REMOTE_DIR_RE.match(s.remote_dir):
        return "Refused: REMOTE_DIR contains disallowed characters."

    env_map = _read_env_map()
    active_level = env_map.get("MINECRAFT_LEVEL", "world")
    active_type = env_map.get("MINECRAFT_LEVEL_TYPE", "minecraft:normal")
    active_mode = env_map.get("MINECRAFT_MODE", "survival")
    active_diff = env_map.get("MINECRAFT_DIFFICULTY", "normal")

    remote_cmd = (
        f"for d in {s.remote_dir}/data/*/; do "
        "name=$(basename \"$d\"); "
        "case \"$name\" in *_nether|*_the_end|plugins|logs|config|cache|libraries|versions|world_nether|world_the_end) continue ;; esac; "
        "if [ -f \"$d/level.dat\" ]; then echo \"$name\"; fi; "
        "done"
    )

    def _run() -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", s.ssh_host, remote_cmd],
            capture_output=True,
            text=True,
            timeout=20,
            check=False,
        )

    proc = await asyncio.to_thread(_run)
    if proc.returncode != 0:
        return f"Failed to list worlds: {proc.stderr.strip() or proc.stdout.strip()}"

    worlds = [w.strip() for w in proc.stdout.splitlines() if w.strip()]
    lines = [
        f"Active world: {active_level} (type={active_type}, mode={active_mode}, difficulty={active_diff})",
        "Saved worlds on batyah-server:",
    ]
    if not worlds:
        lines.append("- (none found)")
    else:
        for w in sorted(worlds):
            marker = "  [ACTIVE]" if w == active_level else ""
            lines.append(f"- {w}{marker}")
    return "\n".join(lines)


@mcp.tool()
async def switch_world(
    world_name: str,
    level_type: Literal["normal", "flat", "large_biomes", "amplified"] = "normal",
    seed: str = "",
    mode: Literal["survival", "creative", "adventure"] = "survival",
    difficulty: Literal["peaceful", "easy", "normal", "hard"] = "normal",
    backup_current: bool = True,
) -> str:
    """Create a new world or switch to an existing saved world on batyah-server without deleting previous worlds. Restarts the Minecraft server (~30s)."""
    s = get_settings()
    if not _SAFE_REMOTE_DIR_RE.match(s.remote_dir):
        return "Refused: REMOTE_DIR contains disallowed characters."

    clean_name = world_name.strip()
    if not _WORLD_NAME_RE.match(clean_name):
        return "Refused: world_name must be 1..32 characters using only letters, numbers, '_' or '-'."
    clean_seed = seed.strip()
    if not _SEED_RE.match(clean_seed):
        return "Refused: seed must be 0..64 characters using only letters, numbers, '_' or '-'."

    backup_msg = ""
    if backup_current:
        backup_msg = await backup_world(label="pre_switch") + "\n"

    full_level_type = f"minecraft:{level_type}"
    _update_env_file(
        {
            "MINECRAFT_LEVEL": clean_name,
            "MINECRAFT_LEVEL_TYPE": full_level_type,
            "MINECRAFT_SEED": clean_seed,
            "MINECRAFT_MODE": mode,
            "MINECRAFT_DIFFICULTY": difficulty,
        }
    )

    def _deploy_and_wait() -> subprocess.CompletedProcess[str]:
        scp = subprocess.run(
            ["scp", "-o", "BatchMode=yes", str(ENV_FILE), f"{s.ssh_host}:{s.remote_dir}/.env"],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
        if scp.returncode != 0:
            return scp

        remote_cmd = (
            f"sed -i 's/\\r$//' '{s.remote_dir}/.env' && "
            f"chmod 600 '{s.remote_dir}/.env' && "
            f"cd '{s.remote_dir}' && docker compose up -d minecraft && "
            "for i in $(seq 1 45); do "
            "st=$(docker inspect -f '{{.State.Health.Status}}' minecraft-server 2>/dev/null || echo starting); "
            "[ \"$st\" = 'healthy' ] && echo 'HEALTH=healthy' && exit 0; "
            "sleep 2; "
            "done; "
            "echo \"HEALTH=$st\" && exit 1"
        )
        return subprocess.run(
            ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", s.ssh_host, remote_cmd],
            capture_output=True,
            text=True,
            timeout=130,
            check=False,
        )

    proc = await asyncio.to_thread(_deploy_and_wait)
    if proc.returncode != 0:
        return (
            f"{backup_msg}World switch failed (exit {proc.returncode}): "
            f"{proc.stderr.strip() or proc.stdout.strip()}"
        )

    seed_info = f", seed={clean_seed}" if clean_seed else ""
    return (
        f"{backup_msg}Switched to world '{clean_name}' (type={full_level_type}, mode={mode}, "
        f"difficulty={difficulty}{seed_info}). Server is healthy — rejoin 'Local AI Minecraft Server' on PS5!"
    )


def main() -> None:
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
