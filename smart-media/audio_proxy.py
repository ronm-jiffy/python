"""Smart Audio-Only Remux engine (zero video transcoding, full Seeking support).

Supports two remux transport strategies for Samsung Tizen 5.5 DLNA:
1. `hls`: FFmpeg audio-only remux into HLS VOD playlist (.m3u8 + .ts segments).
2. `timeseek_ts`: On-demand FFmpeg MPEG-TS pipe starting at any seek offset (`-ss`),
   compatible with DLNA `TimeSeekRange.dlna.org` (`DLNA.ORG_OP=10`).
"""

from __future__ import annotations

import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import List, Optional

from media_probe import MediaInfo, PlaybackDecision


def format_dlna_time(seconds: float) -> str:
    """Format seconds as H:MM:SS (DLNA REL_TIME / TimeSeekRange format)."""
    total = max(0, int(round(seconds)))
    hours, rem = divmod(total, 3600)
    minutes, secs = divmod(rem, 60)
    return f"{hours}:{minutes:02d}:{secs:02d}"


def parse_dlna_time(time_str: str) -> float:
    """Parse DLNA time strings like '0:01:23.500' or '83.5' into seconds."""
    text = time_str.strip()
    if ":" not in text:
        return max(0.0, float(text))
    parts = text.split(":")
    if len(parts) != 3:
        raise ValueError(f"Invalid DLNA time format: {time_str}")
    hours = int(parts[0])
    minutes = int(parts[1])
    secs = float(parts[2])
    return max(0.0, hours * 3600.0 + minutes * 60.0 + secs)


def parse_time_seek_range(header_value: str) -> Optional[float]:
    """Parse DLNA `TimeSeekRange.dlna.org: npt=0:01:30-` into start seconds."""
    if not header_value:
        return None
    text = header_value.strip()
    if "npt=" not in text.lower():
        return None
    idx = text.lower().index("npt=") + 4
    range_part = text[idx:].split("/", 1)[0].strip()
    start_str = range_part.split("-", 1)[0].strip()
    if not start_str:
        return 0.0
    try:
        return parse_dlna_time(start_str)
    except ValueError:
        return None


def build_remux_ffmpeg_args(
    source_path: str | Path,
    decision: PlaybackDecision,
    output_format: str = "mpegts",
    output_target: str = "pipe:1",
    start_sec: float = 0.0,
    hls_segment_time: int = 4,
    hls_segment_pattern: Optional[str] = None,
    ffmpeg_bin: str = "ffmpeg",
    output_ts_offset_sec: Optional[float] = None,
) -> List[str]:
    """Build FFmpeg command line guaranteeing `-c:v copy` (never transcodes video)."""
    cmd: List[str] = [ffmpeg_bin, "-nostdin", "-hide_banner", "-loglevel", "warning", "-fflags", "+genpts"]

    src_str = str(source_path)
    if src_str.startswith(("http://", "https://")):
        # Fast startup + HTTP reconnect while preserving native HTTP Range seeking!
        # (Do NOT pass -reconnect_streamed 1 as it interferes with -ss MKV byte-range seeks)
        cmd.extend(
            [
                "-reconnect",
                "1",
                "-reconnect_delay_max",
                "3",
                "-rw_timeout",
                "15000000",
                "-analyzeduration",
                "2000000",
                "-probesize",
                "2000000",
            ]
        )

    if start_sec > 0:
        cmd.extend(["-ss", f"{start_sec:.3f}"])

    cmd.extend(["-i", src_str])

    # Map primary video and selected audio track explicitly; drop PGS/bitmap subtitles
    # (external Hebrew .srt is delivered cleanly via Samsung DLNA CaptionInfoEx)
    cmd.extend(["-sn", "-map", "0:v:0"])
    if decision.selected_audio_index is not None:
        cmd.extend(["-map", f"0:{decision.selected_audio_index}"])
    else:
        cmd.extend(["-map", "0:a:0?"])

    # STRICT RULE: Zero video transcoding
    cmd.extend(["-c:v", "copy"])

    # Strip Dolby Vision RPU NAL units (type 62) in MPEG-TS/HLS so Samsung Tizen 5.5
    # cleanly renders the HDR10 / HDR10+ base layer without demuxer crashes!
    if getattr(decision, "strip_dolby_vision", False) and output_format in ("mpegts", "hls"):
        cmd.extend(["-bsf:v", "dovi_rpu=strip=1"])

    # Copy audio directly if selected track is already Samsung-native (e.g. E-AC3/Atmos),
    # otherwise transcode audio only to E-AC3
    if getattr(decision, "copy_audio", False):
        cmd.extend(["-c:a", "copy"])
    else:
        audio_codec = decision.target_audio_codec or "eac3"
        cmd.extend(
            [
                "-c:a",
                audio_codec,
                "-b:a",
                decision.target_audio_bitrate,
                "-ac",
                str(decision.target_audio_channels),
            ]
        )

    if output_format == "hls":
        cmd.extend(
            [
                "-f",
                "hls",
                "-hls_time",
                str(hls_segment_time),
                "-hls_list_size",
                "0",
                "-hls_playlist_type",
                "event",
                "-hls_flags",
                "independent_segments",
            ]
        )
        if hls_segment_pattern:
            cmd.extend(["-hls_segment_filename", hls_segment_pattern])
        cmd.append(output_target)
    elif output_format == "mpegts":
        ts_offset = start_sec if output_ts_offset_sec is None else output_ts_offset_sec
        if ts_offset > 0:
            # Preserve timestamps offset when serving an explicit DLNA TimeSeekRange offset
            cmd.extend(["-output_ts_offset", f"{ts_offset:.3f}", "-f", "mpegts", "-mpegts_copyts", "1", output_target])
        else:
            # Re-anchored stream (0-based clock for Samsung Tizen): normalize PTS/DTS cleanly to 0
            # so long `-ss` seeks on 4K HEVC/HDR10+ MKVs never trigger Tizen demuxer ERROR_OCCURRED!
            cmd.extend(["-avoid_negative_ts", "make_zero", "-f", "mpegts", output_target])
    elif output_format == "matroska":
        cmd.extend(["-f", "matroska", output_target])
    else:
        raise ValueError(f"Unsupported output_format: {output_format}")

    return cmd


class HLSRemuxSession:
    """Manages an active FFmpeg Audio-Only Remux producing an HLS playlist + segments."""

    def __init__(
        self,
        source_path: Path,
        decision: PlaybackDecision,
        segment_time: int = 4,
        ffmpeg_bin: str = "ffmpeg",
        work_dir: Optional[Path] = None,
    ) -> None:
        self.source_path = Path(source_path)
        self.decision = decision
        self.segment_time = segment_time
        self.ffmpeg_bin = ffmpeg_bin
        self._owns_dir = work_dir is None
        self.work_dir = Path(work_dir) if work_dir else Path(tempfile.mkdtemp(prefix="smart_media_hls_"))
        self.playlist_path = self.work_dir / "index.m3u8"
        self._proc: Optional[subprocess.Popen] = None
        self._stderr_lines: List[str] = []
        self._stderr_thread: Optional[threading.Thread] = None

    def start(self, wait_ready_sec: float = 10.0) -> Path:
        """Start FFmpeg HLS audio-only remux and wait until playlist + first segment exist."""
        self.work_dir.mkdir(parents=True, exist_ok=True)
        seg_pattern = str(self.work_dir / "seg_%05d.ts")
        cmd = build_remux_ffmpeg_args(
            source_path=self.source_path,
            decision=self.decision,
            output_format="hls",
            output_target=str(self.playlist_path),
            hls_segment_time=self.segment_time,
            hls_segment_pattern=seg_pattern,
            ffmpeg_bin=self.ffmpeg_bin,
        )
        self._proc = subprocess.Popen(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )

        def _drain_stderr() -> None:
            assert self._proc and self._proc.stderr
            for line in self._proc.stderr:
                self._stderr_lines.append(line.rstrip())

        self._stderr_thread = threading.Thread(target=_drain_stderr, daemon=True)
        self._stderr_thread.start()

        deadline = time.time() + wait_ready_sec
        while time.time() < deadline:
            if self.playlist_path.is_file() and (self.work_dir / "seg_00000.ts").is_file():
                return self.playlist_path
            if self._proc.poll() is not None:
                err = "\n".join(self._stderr_lines[-10:])
                raise RuntimeError(f"FFmpeg HLS remux exited early ({self._proc.returncode}): {err}")
            time.sleep(0.1)

        raise TimeoutError("Timed out waiting for FFmpeg HLS playlist and first segment.")

    @property
    def is_finished(self) -> bool:
        return self._proc is not None and self._proc.poll() is not None

    def stop(self) -> None:
        if self._proc is not None and self._proc.poll() is None:
            self._proc.terminate()
            try:
                self._proc.wait(timeout=3.0)
            except subprocess.TimeoutExpired:
                self._proc.kill()
        if self._stderr_thread is not None:
            self._stderr_thread.join(timeout=1.0)
        if self._owns_dir and self.work_dir.exists():
            shutil.rmtree(self.work_dir, ignore_errors=True)


def spawn_timeseek_ts_stream(
    source_path: str | Path,
    decision: PlaybackDecision,
    start_sec: float = 0.0,
    ffmpeg_bin: str = "ffmpeg",
    output_ts_offset_sec: Optional[float] = None,
) -> subprocess.Popen:
    """Spawn FFmpeg streaming an Audio-Only Remux MPEG-TS to stdout from `start_sec`."""
    cmd = build_remux_ffmpeg_args(
        source_path=source_path,
        decision=decision,
        output_format="mpegts",
        output_target="pipe:1",
        start_sec=start_sec,
        ffmpeg_bin=ffmpeg_bin,
        output_ts_offset_sec=output_ts_offset_sec,
    )
    return subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        bufsize=256 * 1024,
    )
