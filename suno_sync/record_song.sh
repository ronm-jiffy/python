#!/usr/bin/env bash
# Record an unlocked local song from data/songs to data/wav/<song_name>.wav (32-bit float WAV).
# Usage:
#   ./record_song.sh Tikva
#   ./record_song.sh "Tikva's Tale"
#   ./record_song.sh "תנינים רעננים"
set -e
cd "$(dirname "$0")"
if [ $# -lt 1 ]; then
    echo "Usage: $0 <song name>"
    exit 1
fi
if [ ! -x .venv/bin/python ]; then
    echo "Missing Python venv at .venv/bin/python"
    exit 1
fi
exec .venv/bin/python record_song.py "$@"
