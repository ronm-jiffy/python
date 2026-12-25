"""End-to-end verification of the home Minecraft server, RCON MCP, and BatyahBot."""

from __future__ import annotations

import asyncio
import json
import socket
import subprocess
import sys
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT_ROOT / "src"))

from minecraft_mcp.config import get_settings
from minecraft_mcp.rcon_client import AsyncRconClient


def check_tcp(host: str, port: int, timeout: float = 5.0) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


async def test_rcon() -> None:
    s = get_settings()
    print(f"[1/4] Checking network exposure on {s.host}...")
    java_ok = check_tcp(s.host, s.port)
    rcon_lan_open = check_tcp(s.host, s.rcon_port, timeout=2.0)
    print(f"      Java port {s.port}/TCP (LAN): {'OK' if java_ok else 'FAIL'}")
    if s.rcon_via_ssh:
        print(f"      RCON port {s.rcon_port}/TCP (LAN): {'CLOSED (good - SSH tunneled)' if not rcon_lan_open else 'WARNING: exposed on LAN'}")
    else:
        print(f"      RCON port {s.rcon_port}/TCP (LAN): {'OK' if rcon_lan_open else 'FAIL'}")
    if not java_ok:
        raise SystemExit("Java port 25565/TCP is not reachable yet.")

    print("[2/4] Verifying RCON commands over encrypted SSH tunnel (/list, /time query gametime)...")
    async with AsyncRconClient(
        s.host, s.rcon_port, s.rcon_password, ssh_host=s.ssh_host if s.rcon_via_ssh else None
    ) as client:
        players = await client.command("list")
        gametime = await client.command("time query gametime")
        print(f"      /list -> {players}")
        print(f"      /time query gametime -> {gametime}")


async def test_bot_and_fill() -> None:
    s = get_settings()
    node_exe = PROJECT_ROOT / ".runtime" / "node" / "node.exe"
    launcher = PROJECT_ROOT / "bot_mcp" / "launcher.mjs"
    if not node_exe.exists():
        raise SystemExit(f"Portable Node not found at {node_exe}. Run scripts\\setup_local.ps1 first.")

    print(f"[3/4] Launching local Bot MCP ({s.bot_username}) and verifying it joins {s.host}:{s.port}...")
    proc = subprocess.Popen(
        [str(node_exe), str(launcher)],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        init_req = {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2024-11-05",
                "capabilities": {},
                "clientInfo": {"name": "verify", "version": "0.1.0"},
            },
        }
        assert proc.stdin is not None and proc.stdout is not None
        proc.stdin.write(json.dumps(init_req) + "\n")
        proc.stdin.flush()

        joined = False
        async with AsyncRconClient(
            s.host, s.rcon_port, s.rcon_password, ssh_host=s.ssh_host if s.rcon_via_ssh else None
        ) as client:
            deadline = time.time() + 25.0
            while time.time() < deadline:
                if proc.poll() is not None:
                    err = proc.stderr.read() if proc.stderr else ""
                    raise SystemExit(f"Bot MCP exited early (code {proc.returncode}): {err}")
                players = await client.command("list")
                if s.bot_username.lower() in players.lower():
                    print(f"      Bot joined! /list -> {players}")
                    joined = True
                    break
                await asyncio.sleep(2.0)

            if not joined:
                err = ""
                proc.terminate()
                try:
                    _, err = proc.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    proc.kill()
                raise SystemExit(f"{s.bot_username} did not appear in /list within 25s.\nStderr:\n{err}")

            print(f"[4/4] Testing scoped /fill in loaded chunks above {s.bot_username} (and cleaning up)...")
            res_fill = await client.command(
                f"execute at {s.bot_username} run fill ~ ~15 ~ ~2 ~15 ~2 minecraft:glowstone replace"
            )
            print(f"      /fill -> {res_fill}")
            res_clear = await client.command(
                f"execute at {s.bot_username} run fill ~ ~15 ~ ~2 ~15 ~2 minecraft:air replace"
            )
            print(f"      cleanup -> {res_clear}")
            if "Successfully filled" not in res_fill:
                raise SystemExit(f"Unexpected /fill response: {res_fill}")
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()


async def main() -> None:
    await test_rcon()
    await test_bot_and_fill()
    print("=== All verification checks PASSED! ===")


if __name__ == "__main__":
    asyncio.run(main())
