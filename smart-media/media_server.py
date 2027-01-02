"""Local HTTP media server with Byte-Range support and Samsung subtitle headers.

Designed for Direct Play to Samsung Tizen TVs (e.g., QE65Q80T) with zero video
transcoding and minimal CPU usage.
"""

from __future__ import annotations

import email.utils
import http.client
import mimetypes
import os
import re
import socket
import threading
import time
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Optional, Tuple
from urllib.parse import quote, unquote, urlsplit

from app_logger import get_logger

http_logger = get_logger("media_server")


RANGE_RE = re.compile(r"^bytes=(\d*)-(\d*)$")

MIME_OVERRIDES = {
    ".mkv": "video/x-matroska",
    ".mp4": "video/mp4",
    ".ts": "video/mp2t",
    ".m3u8": "application/vnd.apple.mpegurl",
    ".srt": "application/x-subrip; charset=utf-8",
    ".vtt": "text/vtt; charset=utf-8",
}


def guess_mime_type(file_path: Path) -> str:
    ext = file_path.suffix.lower()
    if ext in MIME_OVERRIDES:
        return MIME_OVERRIDES[ext]
    guessed, _ = mimetypes.guess_type(str(file_path))
    return guessed or "application/octet-stream"


def parse_byte_range(range_header: str, file_size: int) -> Optional[Tuple[int, int]]:
    """Parse an HTTP Range header into inclusive (start, end) byte offsets.

    Returns None if the header is invalid or unsatisfiable.
    """
    match = RANGE_RE.match(range_header.strip())
    if not match:
        return None
    start_str, end_str = match.groups()
    if start_str == "" and end_str == "":
        return None

    if start_str == "":
        # Suffix byte range: last N bytes
        suffix_len = int(end_str)
        if suffix_len <= 0 or file_size == 0:
            return None
        start = max(file_size - suffix_len, 0)
        end = file_size - 1
        return start, end

    start = int(start_str)
    if start >= file_size:
        return None

    if end_str == "":
        end = file_size - 1
    else:
        end = int(end_str)
        if end < start:
            return None
        end = min(end, file_size - 1)

    return start, end


class MediaRequestHandler(BaseHTTPRequestHandler):
    """Serves a single video file and optional subtitle file with Range support."""

    protocol_version = "HTTP/1.1"
    video_path: Optional[Path] = None
    upstream_video_url: Optional[str] = None
    upstream_video_name: str = "stream.mkv"
    subtitle_path: Optional[Path] = None
    subtitle_version: int = 1
    hls_dir: Optional[Path] = None
    timeseek_decision = None
    duration_sec: float = 0.0
    base_start_sec: float = 0.0
    ffmpeg_bin: str = "ffmpeg"
    base_url: str = ""
    chunk_size: int = 256 * 1024
    verbose: bool = False

    def setup(self) -> None:
        super().setup()
        # Tune TCP socket for multi-hour 4K Direct Play streaming to Samsung Tizen TVs:
        # - TCP_NODELAY avoids Nagle delays on Range/header handshakes
        # - SO_KEEPALIVE keeps paused/long connections alive and detects dead peers cleanly
        try:
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            self.connection.setsockopt(socket.SOL_SOCKET, socket.SO_KEEPALIVE, 1)
            if hasattr(socket, "TCP_KEEPIDLE"):
                self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPIDLE, 30)
            if hasattr(socket, "TCP_KEEPINTVL"):
                self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPINTVL, 10)
            if hasattr(socket, "TCP_KEEPCNT"):
                self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_KEEPCNT, 6)
        except OSError:
            pass

    def log_message(self, format: str, *args) -> None:  # noqa: A002
        msg = format % args
        rng = self.headers.get("Range") or self.headers.get("TimeSeekRange.dlna.org") or ""
        http_logger.info(
            "%s - %s%s",
            self.client_address[0],
            msg,
            f" | seek={rng}" if rng else "",
        )
        if self.verbose:
            print(
                f"[HTTP] {self.client_address[0]} - {msg} | headers={dict(self.headers)}",
                flush=True,
            )

    def _resolve_target(self) -> Tuple[Optional[Path], bool]:
        """Return (file_path, is_subtitle) for the requested URL path."""
        req_path = unquote(self.path.split("?", 1)[0])
        if req_path.startswith("/video/") or req_path == "/video":
            return self.video_path, False
        if req_path.startswith("/subtitle/") or req_path == "/subtitle":
            return self.subtitle_path, True
        if req_path.startswith("/hls/") and self.hls_dir is not None:
            filename = Path(req_path[len("/hls/"):]).name
            candidate = self.hls_dir / filename
            return candidate, False
        return None, False

    def _is_timeseek_stream(self) -> bool:
        req_path = unquote(self.path.split("?", 1)[0])
        has_source = self.video_path is not None or bool(self.upstream_video_url)
        return req_path.startswith("/stream/") and self.timeseek_decision is not None and has_source

    def _is_upstream_video_request(self) -> bool:
        req_path = unquote(self.path.split("?", 1)[0])
        return bool(self.upstream_video_url) and (req_path.startswith("/video/") or req_path == "/video")

    def _current_subtitle_url(self) -> Optional[str]:
        if not (self.subtitle_path and self.subtitle_path.exists() and self.base_url):
            return None
        return f"{self.base_url}/subtitle/{quote(self.subtitle_path.name)}?v={self.subtitle_version}"

    def _serve_upstream_video(self, send_body: bool) -> None:
        assert self.upstream_video_url
        parsed = urlsplit(self.upstream_video_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        target_path = parsed.path or "/"
        if parsed.query:
            target_path = f"{target_path}?{parsed.query}"

        fwd_headers = {"Host": f"{host}:{port}", "Connection": "close"}
        range_header = self.headers.get("Range")
        if range_header:
            fwd_headers["Range"] = range_header

        conn_cls = http.client.HTTPSConnection if parsed.scheme == "https" else http.client.HTTPConnection
        conn = conn_cls(host, port, timeout=60.0)
        try:
            conn.request("GET" if send_body else "HEAD", target_path, headers=fwd_headers)
            up_resp = conn.getresponse()

            self.send_response(up_resp.status)
            ct = up_resp.getheader("Content-Type") or ""
            if not ct or ct == "application/octet-stream":
                ct = guess_mime_type(Path(self.upstream_video_name))
            self.send_header("Content-Type", ct)
            self.send_header("Accept-Ranges", up_resp.getheader("Accept-Ranges") or "bytes")
            self.send_header("Connection", "close")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("transferMode.dlna.org", "Streaming")
            if self.headers.get("getcontentFeatures.dlna.org") == "1":
                self.send_header(
                    "contentFeatures.dlna.org",
                    "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000",
                )
            content_range = up_resp.getheader("Content-Range")
            if content_range:
                self.send_header("Content-Range", content_range)
            content_length = up_resp.getheader("Content-Length")
            if content_length:
                self.send_header("Content-Length", content_length)
            sub_url = self._current_subtitle_url()
            if sub_url:
                self.send_header("CaptionInfo.sec", sub_url)
            self.end_headers()

            if not send_body:
                return

            while True:
                chunk = up_resp.read(self.chunk_size)
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError, OSError):
                    break
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError):
            pass
        except Exception as exc:
            http_logger.error("Upstream proxy error (%s): %s", self.upstream_video_name, exc)
            try:
                self.send_error(HTTPStatus.BAD_GATEWAY, f"Upstream stream error: {exc}")
            except Exception:
                pass
        finally:
            conn.close()

    def _send_common_headers(self, file_path: Path, is_subtitle: bool, stat_res: Optional[os.stat_result] = None) -> None:
        self.send_header("Content-Type", guess_mime_type(file_path))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Connection", "close")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("transferMode.dlna.org", "Streaming" if not is_subtitle else "Background")
        if stat_res is not None:
            self.send_header("Last-Modified", email.utils.formatdate(stat_res.st_mtime, usegmt=True))
            self.send_header("ETag", f'"{stat_res.st_size}-{int(stat_res.st_mtime)}"')
        if self.headers.get("getcontentFeatures.dlna.org") == "1":
            self.send_header("contentFeatures.dlna.org", "DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000")
        if is_subtitle:
            self.send_header("Cache-Control", "no-store, no-cache, must-revalidate")
        if not is_subtitle:
            sub_url = self._current_subtitle_url()
            if sub_url:
                self.send_header("CaptionInfo.sec", sub_url)

    def _serve_timeseek_stream(self, send_body: bool) -> None:
        from audio_proxy import format_dlna_time, parse_time_seek_range, spawn_timeseek_ts_stream

        source_input = self.upstream_video_url or self.video_path
        assert source_input is not None and self.timeseek_decision is not None
        ts_header = self.headers.get("TimeSeekRange.dlna.org", "")
        req_offset = parse_time_seek_range(ts_header) or 0.0
        eff_duration = max(0.0, self.duration_sec - self.base_start_sec) if self.duration_sec > 0 else 0.0
        if eff_duration > 0 and req_offset >= eff_duration:
            req_offset = max(0.0, eff_duration - 1.0)
        actual_start_sec = self.base_start_sec + req_offset
        if self.duration_sec > 0 and actual_start_sec >= self.duration_sec:
            actual_start_sec = max(0.0, self.duration_sec - 1.0)

        if not send_body:
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "video/mp2t")
            self.send_header("Connection", "close")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("transferMode.dlna.org", "Streaming")
            self.send_header("contentFeatures.dlna.org", "DLNA.ORG_OP=10;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000")
            if eff_duration > 0:
                dur_str = format_dlna_time(eff_duration)
                start_str = format_dlna_time(req_offset)
                self.send_header("TimeSeekRange.dlna.org", f"npt={start_str}-{dur_str}/{dur_str}")
            if self.subtitle_path and self.subtitle_path.exists() and self.base_url:
                sub_url = f"{self.base_url}/subtitle/{quote(self.subtitle_path.name)}"
                self.send_header("CaptionInfo.sec", sub_url)
            self.end_headers()
            return

        http_logger.info(
            "Incoming /stream/ request: actual_start=%.1fs (base=%.1fs + req=%.1fs) strip_dv=%s copy_audio=%s hdr_seek=%s",
            actual_start_sec,
            self.base_start_sec,
            req_offset,
            getattr(self.timeseek_decision, "strip_dolby_vision", False),
            getattr(self.timeseek_decision, "copy_audio", False),
            ts_header or "none",
        )
        proc = spawn_timeseek_ts_stream(
            source_path=source_input,
            decision=self.timeseek_decision,
            start_sec=actual_start_sec,
            ffmpeg_bin=self.ffmpeg_bin,
            output_ts_offset_sec=req_offset,
        )
        stderr_tail: list[str] = []

        def _drain_ffmpeg_stderr() -> None:
            if proc.stderr is None:
                return
            try:
                for raw_ln in proc.stderr:
                    ln = raw_ln.decode("utf-8", errors="replace").rstrip()
                    if ln:
                        stderr_tail.append(ln)
                        if len(stderr_tail) > 15:
                            stderr_tail.pop(0)
            except Exception:
                pass

        stderr_thread = threading.Thread(target=_drain_ffmpeg_stderr, daemon=True)
        stderr_thread.start()

        client_disconnected = False
        headers_sent = False
        try:
            assert proc.stdout is not None
            # Wait for the first real MPEG-TS packet BEFORE sending HTTP 200 headers
            # so Tizen's 20s read timeout doesn't expire while FFmpeg seeks in TorrServer!
            first_chunk = proc.stdout.read(65536)
            if not first_chunk:
                self.send_error(HTTPStatus.BAD_GATEWAY, "FFmpeg produced no stream data")
                return

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "video/mp2t")
            self.send_header("Connection", "close")
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("transferMode.dlna.org", "Streaming")
            self.send_header("contentFeatures.dlna.org", "DLNA.ORG_OP=10;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000")
            self.send_header("Transfer-Encoding", "chunked")
            if eff_duration > 0:
                dur_str = format_dlna_time(eff_duration)
                start_str = format_dlna_time(req_offset)
                self.send_header("TimeSeekRange.dlna.org", f"npt={start_str}-{dur_str}/{dur_str}")
            sub_url = self._current_subtitle_url()
            if sub_url:
                self.send_header("CaptionInfo.sec", sub_url)
            self.end_headers()
            headers_sent = True

            try:
                self.wfile.write(f"{len(first_chunk):x}\r\n".encode("ascii"))
                self.wfile.write(first_chunk)
                self.wfile.write(b"\r\n")
            except (BrokenPipeError, ConnectionResetError):
                client_disconnected = True

            while not client_disconnected:
                chunk = proc.stdout.read(self.chunk_size)
                if not chunk:
                    break
                try:
                    self.wfile.write(f"{len(chunk):x}\r\n".encode("ascii"))
                    self.wfile.write(chunk)
                    self.wfile.write(b"\r\n")
                except (BrokenPipeError, ConnectionResetError):
                    client_disconnected = True
                    break
            if headers_sent and not client_disconnected:
                try:
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    pass
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=2.0)
                except Exception:
                    proc.kill()
                    try:
                        proc.wait(timeout=2.0)
                    except Exception:
                        pass
            stderr_thread.join(timeout=1.0)
            if not client_disconnected and proc.returncode not in (0, None) and stderr_tail:
                err_text = " | ".join(stderr_tail[-6:])
                http_logger.error("FFmpeg exited rc=%s start=%.1fs | %s", proc.returncode, actual_start_sec, err_text)
                print(
                    f"[FFMPEG ERROR] rc={proc.returncode} start={actual_start_sec}s | {err_text}",
                    flush=True,
                )
            elif not client_disconnected:
                http_logger.info("FFmpeg stream ended cleanly (rc=%s, start=%.1fs)", proc.returncode, actual_start_sec)

    def do_HEAD(self) -> None:  # noqa: N802
        self._serve(send_body=False)

    def do_GET(self) -> None:  # noqa: N802
        self._serve(send_body=True)

    def _serve(self, send_body: bool) -> None:
        if self._is_timeseek_stream():
            self._serve_timeseek_stream(send_body=send_body)
            return

        if self._is_upstream_video_request():
            self._serve_upstream_video(send_body=send_body)
            return

        target, is_subtitle = self._resolve_target()
        if target is None or not target.is_file():
            self.send_error(HTTPStatus.NOT_FOUND, "File not found")
            return

        stat_res = os.stat(target)
        file_size = stat_res.st_size
        range_header = self.headers.get("Range")

        if range_header:
            parsed = parse_byte_range(range_header, file_size)
            if parsed is None:
                self.send_response(HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)
                self.send_header("Content-Range", f"bytes */{file_size}")
                self.end_headers()
                return
            start, end = parsed
            content_length = end - start + 1
            self.send_response(HTTPStatus.PARTIAL_CONTENT)
            self._send_common_headers(target, is_subtitle, stat_res=stat_res)
            self.send_header("Content-Range", f"bytes {start}-{end}/{file_size}")
            self.send_header("Content-Length", str(content_length))
            self.end_headers()
        else:
            start, end = 0, max(file_size - 1, 0)
            content_length = file_size
            self.send_response(HTTPStatus.OK)
            self._send_common_headers(target, is_subtitle, stat_res=stat_res)
            self.send_header("Content-Length", str(content_length))
            self.end_headers()

        if not send_body or content_length == 0:
            return

        t_start = time.monotonic()
        bytes_sent = 0
        disconnect_err: Optional[str] = None
        try:
            with target.open("rb") as fh:
                fh.seek(start)
                remaining = content_length
                while remaining > 0:
                    try:
                        chunk = fh.read(min(self.chunk_size, remaining))
                    except OSError as read_exc:
                        http_logger.error(
                            "Local disk read error on %s at offset %d: %s",
                            target.name,
                            start + bytes_sent,
                            read_exc,
                        )
                        disconnect_err = f"disk_read:{type(read_exc).__name__}:{read_exc}"
                        break
                    if not chunk:
                        break
                    try:
                        self.wfile.write(chunk)
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, TimeoutError, OSError) as net_exc:
                        disconnect_err = f"net:{type(net_exc).__name__}"
                        break
                    n = len(chunk)
                    bytes_sent += n
                    remaining -= n
        finally:
            elapsed = time.monotonic() - t_start
            if not is_subtitle and disconnect_err and elapsed >= 5.0:
                http_logger.info(
                    "Local stream closed (%s) | file=%s offset=%d sent=%.1fMB elapsed=%.0fs",
                    disconnect_err,
                    target.name,
                    start + bytes_sent,
                    bytes_sent / (1024 * 1024),
                    elapsed,
                )


class _ResilientMediaHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer tuned for long-running LAN video streams."""

    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 32


class MediaServer:
    """Managed threaded HTTP server for local Direct Play POC."""

    def __init__(
        self,
        video_path: Optional[Path] = None,
        subtitle_path: Optional[Path] = None,
        host: str = "0.0.0.0",
        port: int = 8765,
        advertised_host: Optional[str] = None,
        verbose: bool = False,
        hls_dir: Optional[Path] = None,
        timeseek_decision=None,
        duration_sec: float = 0.0,
        base_start_sec: float = 0.0,
        ffmpeg_bin: str = "ffmpeg",
        upstream_video_url: Optional[str] = None,
        upstream_video_name: Optional[str] = None,
    ) -> None:
        self.video_path = Path(video_path) if video_path else None
        self.upstream_video_url = upstream_video_url
        self.upstream_video_name = (
            upstream_video_name
            or (self.video_path.name if self.video_path else "stream.mkv")
        )
        self.subtitle_path = Path(subtitle_path) if subtitle_path else None
        self._subtitle_version: int = 1
        self.host = host
        self.port = port
        self._advertised_host = advertised_host
        self.verbose = verbose
        self.hls_dir = Path(hls_dir) if hls_dir else None
        self.timeseek_decision = timeseek_decision
        self.duration_sec = duration_sec
        self.base_start_sec = max(0.0, float(base_start_sec))
        self.ffmpeg_bin = ffmpeg_bin
        self._httpd: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self._handler_cls = None

    @property
    def bound_port(self) -> int:
        if self._httpd is None:
            return self.port
        return self._httpd.server_address[1]

    @property
    def base_url(self) -> str:
        host = self._advertised_host or (
            "127.0.0.1" if self.host in ("0.0.0.0", "") else self.host
        )
        return f"http://{host}:{self.bound_port}"

    @property
    def video_url(self) -> str:
        name = self.video_path.name if self.video_path else self.upstream_video_name
        return f"{self.base_url}/video/{quote(name)}"

    @property
    def hls_url(self) -> str:
        return f"{self.base_url}/hls/index.m3u8"

    @property
    def timeseek_url(self) -> str:
        stem = self.video_path.stem if self.video_path else Path(self.upstream_video_name).stem
        return f"{self.base_url}/stream/{quote(stem)}.ts"

    @property
    def subtitle_url(self) -> Optional[str]:
        if not self.subtitle_path:
            return None
        return f"{self.base_url}/subtitle/{quote(self.subtitle_path.name)}?v={self._subtitle_version}"

    def set_subtitle_path(self, subtitle_path: Optional[Path]) -> None:
        """Hot-swap the served subtitle file while the server is running (with cache-busting)."""
        self.subtitle_path = Path(subtitle_path) if subtitle_path else None
        self._subtitle_version += 1
        if self._handler_cls is not None:
            self._handler_cls.subtitle_path = self.subtitle_path
            self._handler_cls.subtitle_version = self._subtitle_version

    def set_base_start_sec(self, base_start_sec: float) -> None:
        """Update the MPEG-TS base start offset for exact subtitle-synced resume/seek."""
        self.base_start_sec = max(0.0, float(base_start_sec))
        if self._handler_cls is not None:
            self._handler_cls.base_start_sec = self.base_start_sec

    def start(self) -> None:
        handler_cls = type(
            "BoundMediaRequestHandler",
            (MediaRequestHandler,),
            {
                "video_path": self.video_path,
                "upstream_video_url": self.upstream_video_url,
                "upstream_video_name": self.upstream_video_name,
                "subtitle_path": self.subtitle_path,
                "subtitle_version": self._subtitle_version,
                "hls_dir": self.hls_dir,
                "timeseek_decision": self.timeseek_decision,
                "duration_sec": self.duration_sec,
                "base_start_sec": self.base_start_sec,
                "ffmpeg_bin": self.ffmpeg_bin,
                "verbose": self.verbose,
            },
        )
        self._handler_cls = handler_cls
        self._httpd = _ResilientMediaHTTPServer((self.host, self.port), handler_cls)
        handler_cls.base_url = self.base_url
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()

    def stop(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None

    def __enter__(self) -> "MediaServer":
        self.start()
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.stop()
