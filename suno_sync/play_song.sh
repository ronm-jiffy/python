#!/usr/bin/env bash
# Play songs from your Suno library on this machine's speakers (stream only - nothing is saved).
#   ./play_song.sh                  newest song
#   ./play_song.sh skibidi          first song whose title contains "skibidi"
#   ./play_song.sh --random         whole library, shuffled      (--all = newest first)
#   ./play_song.sh --list           list songs
# Keys: q = next song, Ctrl+C = stop.  Needs: python3, python3-venv, mpv (sudo apt install mpv python3-venv)
# Uses the same .env and data/suno_cookie.txt as the Docker container (the container itself has no sound).
set -e
cd "$(dirname "$0")"
if [ ! -x .venv/bin/python ]; then
    echo "First run: creating the Python environment..."
    python3 -m venv .venv
    .venv/bin/pip install -q -r requirements.txt
fi
if ! command -v mpv >/dev/null && ! command -v ffplay >/dev/null && ! command -v cvlc >/dev/null; then
    echo "No player found - install one:  sudo apt install mpv"; exit 1
fi
exec .venv/bin/python local_run.py play "$@"
