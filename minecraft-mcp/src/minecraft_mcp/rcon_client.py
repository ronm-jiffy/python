"""Pure-Python async Source RCON client with encrypted SSH stdio tunneling."""

from __future__ import annotations

import asyncio
import struct

PACKET_TYPE_AUTH = 3
PACKET_TYPE_AUTH_RESPONSE = 2
PACKET_TYPE_COMMAND = 2
PACKET_TYPE_RESPONSE = 0


class RconError(RuntimeError):
    """Raised when an RCON connection, auth, or command fails."""


class AsyncRconClient:
    """Async Source RCON client supporting direct TCP or encrypted SSH (-W) tunneling."""

    def __init__(
        self,
        host: str,
        port: int,
        password: str,
        timeout: float = 10.0,
        ssh_host: str | None = None,
    ) -> None:
        self.host = host
        self.port = port
        self.password = password
        self.timeout = timeout
        self.ssh_host = ssh_host
        self._reader: asyncio.StreamReader | None = None
        self._writer: asyncio.StreamWriter | None = None
        self._proc: asyncio.subprocess.Process | None = None
        self._request_id = 1

    async def __aenter__(self) -> "AsyncRconClient":
        await self.connect()
        return self

    async def __aexit__(self, exc_type, exc, tb) -> None:
        await self.close()

    def _next_id(self) -> int:
        self._request_id = (self._request_id % 2_000_000_000) + 1
        return self._request_id

    @staticmethod
    def _encode_packet(req_id: int, pkt_type: int, payload: str) -> bytes:
        body = payload.encode("utf-8") + b"\x00\x00"
        length = 4 + 4 + len(body)
        return struct.pack("<iii", length, req_id, pkt_type) + body

    async def _read_packet(self) -> tuple[int, int, str]:
        assert self._reader is not None
        raw_len = await asyncio.wait_for(self._reader.readexactly(4), timeout=self.timeout)
        (length,) = struct.unpack("<i", raw_len)
        if length < 10 or length > 1_048_576:
            raise RconError(f"Invalid RCON packet length: {length}")
        data = await asyncio.wait_for(self._reader.readexactly(length), timeout=self.timeout)
        req_id, pkt_type = struct.unpack("<ii", data[:8])
        payload = data[8:-2].decode("utf-8", errors="replace")
        return req_id, pkt_type, payload

    async def connect(self) -> None:
        if not self.password:
            raise RconError("MINECRAFT_RCON_PASSWORD is empty. Check C:\\Python\\minecraft-mcp\\.env")
        try:
            if self.ssh_host:
                # Encrypted tunnel directly to loopback RCON on batyah-server via OpenSSH -W
                self._proc = await asyncio.create_subprocess_exec(
                    "ssh",
                    "-o",
                    "BatchMode=yes",
                    "-o",
                    "ConnectTimeout=10",
                    "-W",
                    f"127.0.0.1:{self.port}",
                    self.ssh_host,
                    stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE,
                )
                assert self._proc.stdout is not None and self._proc.stdin is not None
                self._reader = self._proc.stdout
                self._writer = self._proc.stdin
            else:
                self._reader, self._writer = await asyncio.wait_for(
                    asyncio.open_connection(self.host, self.port),
                    timeout=self.timeout,
                )
        except Exception as exc:
            await self.close()
            target = f"ssh://{self.ssh_host}->127.0.0.1:{self.port}" if self.ssh_host else f"{self.host}:{self.port}"
            raise RconError(f"Could not connect to RCON at {target}: {exc}") from exc

        auth_id = self._next_id()
        self._writer.write(self._encode_packet(auth_id, PACKET_TYPE_AUTH, self.password))
        await asyncio.wait_for(self._writer.drain(), timeout=self.timeout)

        while True:
            resp_id, pkt_type, _ = await self._read_packet()
            if pkt_type == PACKET_TYPE_AUTH_RESPONSE:
                if resp_id == -1 or resp_id != auth_id:
                    await self.close()
                    raise RconError("RCON authentication failed (wrong password).")
                break

    async def command(self, cmd: str) -> str:
        if "\r" in cmd or "\n" in cmd or "\x00" in cmd:
            raise RconError("Rejected command containing newline or null byte.")
        clean_cmd = cmd.lstrip("/").strip()
        for attempt in range(2):
            if self._writer is None or self._reader is None:
                await self.connect()
            assert self._writer is not None

            cmd_id = self._next_id()
            try:
                self._writer.write(self._encode_packet(cmd_id, PACKET_TYPE_COMMAND, clean_cmd))
                await asyncio.wait_for(self._writer.drain(), timeout=self.timeout)
                resp_id, _, payload = await self._read_packet()
                if resp_id != cmd_id:
                    raise RconError(f"Mismatched RCON response id: expected {cmd_id}, got {resp_id}")
                return payload.strip()
            except (asyncio.IncompleteReadError, ConnectionError, BrokenPipeError):
                await self.close()
                if attempt == 1:
                    raise
        return ""

    async def close(self) -> None:
        if self._writer is not None:
            try:
                self._writer.close()
                if self._proc is None:
                    await self._writer.wait_closed()
            except Exception:
                pass
            self._writer = None
            self._reader = None
        if self._proc is not None:
            try:
                if self._proc.returncode is None:
                    self._proc.terminate()
                    try:
                        await asyncio.wait_for(self._proc.wait(), timeout=2.0)
                    except asyncio.TimeoutError:
                        self._proc.kill()
                        await self._proc.wait()
            except Exception:
                pass
            self._proc = None


async def run_rcon_command(
    host: str,
    port: int,
    password: str,
    cmd: str,
    timeout: float = 10.0,
    ssh_host: str | None = None,
) -> str:
    """Convenience helper that opens an RCON session, runs one command, and closes cleanly."""
    async with AsyncRconClient(host, port, password, timeout=timeout, ssh_host=ssh_host) as client:
        return await client.command(cmd)
