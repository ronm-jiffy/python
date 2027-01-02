from __future__ import annotations

import os
import re
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SUNO_SYNC_DIR = ROOT
if str(SUNO_SYNC_DIR) not in sys.path:
    sys.path.insert(0, str(SUNO_SYNC_DIR))

from local_run import play_song  # noqa: E402
from wav_to_mp3 import wav_to_mp3  # noqa: E402

OUTPUT_DIR = Path(os.environ.get("DATA_DIR", ROOT / "data")) / "wav"


def _safe_filename(name: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|]+', "_", name.strip()).strip(".")
    return cleaned or "song"


def _capture_source() -> str:
    """Sound-card source to record: $RECORD_SOURCE, else the default sink's monitor."""
    source = os.environ.get("RECORD_SOURCE")
    if source:
        return source
    try:
        sink = subprocess.check_output(["pactl", "get-default-sink"], text=True).strip()
        if sink:
            return f"{sink}.monitor"
    except (OSError, subprocess.CalledProcessError):
        pass
    return "default"


def record_song(song_name: str, *, browser: bool | None = None) -> Path:
    """Play song_name on the sound card and record that output to data/wav/<song_name>.wav.

    The audio is captured directly from the sound card (PulseAudio/PipeWire
    monitor source) via ffmpeg, not decoded by mpv. Pass browser=True to play it
    through Suno's web player. Returns the WAV path.
    """
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg is required to capture the sound card")

    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    output_wav = OUTPUT_DIR / f"{_safe_filename(song_name)}.wav"

    recorder = subprocess.Popen(
        [
            "ffmpeg", "-y", "-loglevel", "error",
            "-f", "pulse", "-i", _capture_source(),
            "-ar", "48000", "-ac", "2",
            str(output_wav),
        ],
        stdin=subprocess.DEVNULL,
    )
    try:
        time.sleep(0.5)  # let ffmpeg attach before playback starts
        if recorder.poll() is not None:
            raise RuntimeError("Could not open the capture source; set RECORD_SOURCE")
        rc = play_song(song_name, browser=browser)  # normal playback through the speakers
        time.sleep(0.5)  # catch trailing audio buffer
    finally:
        if recorder.poll() is None:
            recorder.send_signal(signal.SIGINT)  # lets ffmpeg finalize the WAV header
            try:
                recorder.wait(timeout=10)
            except subprocess.TimeoutExpired:
                recorder.kill()

    if rc != 0 or not output_wav.is_file():
        raise RuntimeError(f"Failed to record '{song_name}' (exit code {rc})")
    return output_wav


def record_song_mp3(song_name: str, mp3: Path, duration: float | None = None) -> Path:
    """Record song_name via the browser player, then convert to `mp3` using Suno's duration."""
    wav = record_song(song_name, browser=True)
    return wav_to_mp3(wav, mp3, trim_silence=True, target_duration=duration, song_name=song_name)


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(f"usage: {sys.argv[0]} SONG_NAME")

    song_name = " ".join(sys.argv[1:])
    print(record_song(song_name))
