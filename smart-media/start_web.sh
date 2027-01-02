#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")"

export SMART_MEDIA_TV_IP="${SMART_MEDIA_TV_IP:-10.0.1.197}"
export SMART_MEDIA_TV_MAC="${SMART_MEDIA_TV_MAC:-4C-C9-5E-F6-B6-C1}"
export SMART_MEDIA_ADVERTISED_HOST="${SMART_MEDIA_ADVERTISED_HOST:-10.0.1.238}"
export SMART_MEDIA_SERVER_PORT="${SMART_MEDIA_SERVER_PORT:-8765}"
export SMART_MEDIA_TORRSERVER_URL="${SMART_MEDIA_TORRSERVER_URL:-http://127.0.0.1:8090}"
export SMART_MEDIA_WEB_PORT="${SMART_MEDIA_WEB_PORT:-8088}"

exec .venv/bin/uvicorn web_app:app --host 0.0.0.0 --port "${SMART_MEDIA_WEB_PORT}" --timeout-graceful-shutdown 3
