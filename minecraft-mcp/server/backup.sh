#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKUP_DIR="${SCRIPT_DIR}/backups"
DATA_DIR="${SCRIPT_DIR}/data"
CONTAINER="minecraft-server"
LABEL="${1:-}"

mkdir -p "${BACKUP_DIR}"
TIMESTAMP="$(date +%Y%m%d_%H%M%S)"
SUFFIX=""
if [[ -n "${LABEL}" ]]; then
  SUFFIX="_${LABEL}"
fi
ARCHIVE="${BACKUP_DIR}/world_${TIMESTAMP}${SUFFIX}.tar.gz"

cleanup() {
  docker exec "${CONTAINER}" rcon-cli "save-on" >/dev/null 2>&1 || true
}
trap cleanup EXIT

if ! docker ps --format '{{.Names}}' | grep -qx "${CONTAINER}"; then
  echo "Container ${CONTAINER} is not running." >&2
  exit 1
fi

# Read active world folder name from .env (defaults to "world")
LEVEL_NAME="world"
if [[ -f "${SCRIPT_DIR}/.env" ]]; then
  ENV_LEVEL="$(grep -E '^MINECRAFT_LEVEL=' "${SCRIPT_DIR}/.env" | tail -n 1 | cut -d'=' -f2- | tr -d '\r\"'\'' ')"
  if [[ -n "${ENV_LEVEL}" ]]; then
    LEVEL_NAME="${ENV_LEVEL}"
  fi
fi

ARCHIVE_NAME="${LEVEL_NAME}_${TIMESTAMP}${SUFFIX}.tar.gz"
ARCHIVE="${BACKUP_DIR}/${ARCHIVE_NAME}"

docker exec "${CONTAINER}" rcon-cli "save-off" >/dev/null
docker exec "${CONTAINER}" rcon-cli "save-all flush" >/dev/null
sleep 2

docker exec "${CONTAINER}" sh -c "
  set -e
  cd /data
  DIRS=''
  for d in '${LEVEL_NAME}' '${LEVEL_NAME}_nether' '${LEVEL_NAME}_the_end'; do
    if [ -d \"\$d\" ]; then DIRS=\"\$DIRS \$d\"; fi
  done
  if [ -z \"\$DIRS\" ]; then
    echo 'No world directories found in /data for ${LEVEL_NAME}.' >&2
    exit 1
  fi
  tar -czf \"/backups/${ARCHIVE_NAME}\" \$DIRS
"

SIZE="$(du -h "${ARCHIVE}" | cut -f1)"
echo "Backup created: ${ARCHIVE} (${SIZE})"
