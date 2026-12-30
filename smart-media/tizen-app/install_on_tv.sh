#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
TV_IP="${1:-10.0.1.197}"
BUILD_ONLY="${2:-}"
IMAGE="ghcr.io/georift/install-jellyfin-tizen:latest"
CERT_DIR="${TIZEN_CERT_DIR:-}"
CERT_PASS="${TIZEN_CERT_PASSWORD:-}"

CERT_MOUNTS=()
if [[ -n "$CERT_DIR" && -f "$CERT_DIR/author.p12" && -f "$CERT_DIR/distributor.p12" ]]; then
  CERT_MOUNTS+=(-v "$CERT_DIR:/certificates:ro")
fi

docker run --rm --network host --entrypoint bash \
  -v "$SCRIPT_DIR:/work" \
  "${CERT_MOUNTS[@]}" \
  -e TV_IP="$TV_IP" \
  -e BUILD_ONLY="$BUILD_ONLY" \
  -e CERT_PASS="$CERT_PASS" \
  "$IMAGE" -lc '
set -euo pipefail
mkdir -p /tmp/smapp
cp /work/config.xml /work/index.html /work/icon.png /tmp/smapp/

PROFILE_NAME=$(grep -oE "<profile name=\"[^\"]+\"" /home/developer/tizen-studio-data/profile/profiles.xml | head -n1 | cut -d\" -f2 || true)
echo "Default Tizen signing profile: ${PROFILE_NAME:-none}"

if [[ -f /certificates/author.p12 && -f /certificates/distributor.p12 && -n "${CERT_PASS}" ]]; then
  echo "Using custom Samsung certificates from /certificates..."
  cp /home/developer/profile.xml /tmp/custom_profile.xml
  sed -i "s/_CERTIFICATEPASSWORD_/${CERT_PASS}/g" /tmp/custom_profile.xml
  sed -i "/<\/profile>/ r /tmp/custom_profile.xml" /home/developer/tizen-studio-data/profile/profiles.xml
  PROFILE_NAME="custom"
fi

if [[ -n "$PROFILE_NAME" ]]; then
  tizen package -t wgt -s "$PROFILE_NAME" -o /work -- /tmp/smapp
else
  tizen package -t wgt -o /work -- /tmp/smapp
fi

WGT_FILE=$(ls -1 /work/*.wgt | head -n1)
echo "Built signed package: $WGT_FILE"
ls -lh "$WGT_FILE"

if [[ "$BUILD_ONLY" == "--build-only" ]]; then
  exit 0
fi

echo "Connecting via SDB to Samsung TV at $TV_IP..."
sdb connect "$TV_IP"
sdb devices
TV_NAME=$(sdb devices | grep -E "device[[:space:]]+" | awk "{print \$NF}" | head -n1)
if [[ -z "$TV_NAME" ]]; then
  echo "ERROR: Could not find connected Samsung TV device in sdb devices."
  echo "Make sure Developer Mode is ON, Host PC IP is 10.0.1.238, and TV was rebooted."
  exit 1
fi
echo "Installing $(basename "$WGT_FILE") onto TV target: $TV_NAME ..."
tizen install -n "$(basename "$WGT_FILE")" -t "$TV_NAME" -- /work
echo "SUCCESS! smart-media is installed on Samsung TV ($TV_NAME)!"
'
