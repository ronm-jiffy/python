from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SUNO_SYNC_DIR = ROOT / "suno_sync"
if str(SUNO_SYNC_DIR) not in sys.path:
    sys.path.insert(0, str(SUNO_SYNC_DIR))

from local_run import play_song  # noqa: E402

OUTPUT_DIR = ROOT / "data" / "wav"


def _safe_filename(name: str) -> str:
    cleaned = re.sub(r'[\\/:*?"<>|]+', "_", name.strip()).strip(".")
    return cleaned or "song"


def record_song(song_name: str) -> Path:
    """Stream song_name silently via mpv and save it to data/wav/<song_name>.wav.

    Returns the path of the recorded WAV file.
    """
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    output_wav = OUTPUT_DIR / f"{_safe_filename(song_name)}.wav"

    rc = play_song(song_name, output_wav=output_wav)
    if rc != 0 or not output_wav.is_file():
        raise RuntimeError(f"Failed to record '{song_name}' (exit code {rc})")

    return output_wav


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(f"usage: {sys.argv[0]} SONG_NAME")

    song_name = " ".join(sys.argv[1:])
    print(record_song(song_name))
