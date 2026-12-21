#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

# Optional single-song test:  ./sync_songs.sh "Song title"
# Runs locally from .venv (locked songs need this machine's sound card), not in Docker.
SONG="${1:-}"
run_app() {
  if [ -n "$SONG" ]; then .venv/bin/python local_run.py "$@"; else docker compose run --rm -T suno-sync "$@"; fi
}

echo "=== 1/2  Syncing ${SONG:+'$SONG' from }Suno ==="
SYNC_RESULT=0
if [ -n "$SONG" ]; then run_app sync --song "$SONG" || SYNC_RESULT=$?; else run_app sync || SYNC_RESULT=$?; fi
if [ "$SYNC_RESULT" -ne 0 ]; then
  echo "Some songs failed to sync (exit $SYNC_RESULT). Check logs above."
fi

echo ""
echo "=== 2/2  Updating the phone page ==="
run_app phone-page

if git diff --quiet -- web/songs.html && git ls-files --error-unmatch web/songs.html >/dev/null 2>&1; then
  echo "No changes - phone page is already up to date."
else
  echo "Publishing to GitHub..."
  git add -- web/songs.html
  git commit -q -m "suno_sync: update My songs page" -- web/songs.html
  git push -q
  echo "Done. GitHub updates the page in about a minute."
fi

exit "$SYNC_RESULT"
