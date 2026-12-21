"""Run suno-sync without Docker (Windows PC, or the Linux server host for `play`).

Loads settings from .env (like docker compose does) and uses ./data instead of /data.
Usage:  .venv\\Scripts\\python.exe local_run.py <command> [args]   e.g.  serve | sync | phone-page

Can also be imported from another Python script to play songs:
    from local_run import play_song
    play_song("my song")
"""
from __future__ import annotations

import os
import sys
import warnings
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"

_env_initialized = False


def setup_env() -> None:
    """Load .env and configure local data paths (safe to call multiple times)."""
    global _env_initialized
    if _env_initialized:
        return

    env_file = ROOT / ".env"
    if env_file.is_file():
        for line in env_file.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                key, value = line.split("=", 1)
                os.environ.setdefault(key.strip(), value.strip())

    os.environ.update(
        {
            "DATA_DIR": str(DATA),
            "SUNO_COOKIE_FILE": str(DATA / "suno_cookie.txt"),
            "GDRIVE_CLIENT_SECRET": str(DATA / "google_client_secret.json"),
            "GDRIVE_TOKEN": str(DATA / "google_token.json"),
        }
    )
    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    warnings.filterwarnings("ignore", category=FutureWarning)  # google libs nag about old Python versions
    _env_initialized = True


def play_song(
    query: str = "",
    *,
    mode: str | None = None,
    random: bool = False,
    all_songs: bool = False,
    list_only: bool = False,
    output_wav: str | Path | None = None,
    browser: bool | None = None,
) -> int:
    """Play song(s) from your Suno library on this machine's speakers, or record local songs to WAV.

    Args:
        query: Words from the song title to match (empty = newest song).
        mode: Explicit mode ("newest", "first", "all", "random"). If omitted,
            derived from `random`, `all_songs`, `list_only`, and `query`.
        random: Shuffle and play all matching songs.
        all_songs: Play all matching songs, newest first.
        list_only: Print matching songs without playing them.
        output_wav: Optional path to write decoded local audio silently to a WAV file
            via mpv (--ao=pcm) instead of playing through speakers.
        browser: None (default) = auto-detect (uses local mp3 / mpv when available,
            switches to Suno's web player in Chromium when needed); True = force
            browser playback; False = never use browser.

    Returns:
        0 on success, non-zero if no matching playable songs were found or playback failed.
    """
    setup_env()
    from app import player
    from app.config import Config

    if mode is None:
        mode = "random" if random else "all" if (all_songs or list_only) else "newest"
        if query and mode == "newest":
            mode = "first"

    return player.run(Config(), query, mode, list_only=list_only, output_wav=output_wav, browser=browser)


def _cli() -> int:
    setup_env()
    os.chdir(ROOT)
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")  # Hebrew titles in the Windows console
        except Exception:
            pass

    from app.__main__ import main

    return main(sys.argv[1:])


if __name__ == "__main__":
    sys.exit(_cli())
