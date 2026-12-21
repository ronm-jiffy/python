"""Importable play_song() helper (with automatic local-vs-browser playback selection).

Usage from another Python script:
    from play_song import play_song

    play_song("Tikva")                           # auto: plays local mp3 if synced, else browser if needed
    play_song("ארוחת ערב סקיבידי פה פה")          # auto: uses Suno web player in Chromium
    play_song("Tikva", browser=True)             # force Suno web player in Chromium
    play_song("Tikva", browser=False)            # force local player (mpv/ffplay)
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
SUNO_SYNC_DIR = ROOT
if str(SUNO_SYNC_DIR) not in sys.path:
    sys.path.insert(0, str(SUNO_SYNC_DIR))

from local_run import get_song_duration, play_song  # noqa: E402, F401

__all__ = ["play_song", "get_song_duration"]


def _cli(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="Play songs from your Suno library.")
    p.add_argument("query", nargs="*", help="words from the song title (default: newest)")
    g = p.add_mutually_exclusive_group()
    g.add_argument("--random", action="store_true", help="all matching songs, shuffled")
    g.add_argument("--all", dest="all_songs", action="store_true", help="all matching songs, newest first")
    p.add_argument("--list", dest="list_only", action="store_true", help="only list matching songs")
    bg = p.add_mutually_exclusive_group()
    bg.add_argument("--browser", dest="browser", action="store_true", default=None, help="force browser playback")
    bg.add_argument("--no-browser", dest="browser", action="store_false", help="disable automatic browser fallback")
    args = p.parse_args(argv)
    return play_song(
        " ".join(args.query),
        random=args.random,
        all_songs=args.all_songs,
        list_only=args.list_only,
        browser=args.browser,
    )


if __name__ == "__main__":
    sys.exit(_cli())
