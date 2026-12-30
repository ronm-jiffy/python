#!/usr/bin/env bash
# Safe External USB HDD Automount + SMB (Samba) Network Share Setup for Ubuntu Server (NUC)
#
# - Mounts the external HDD safely with `nofail,x-systemd.device-timeout=5` so the NUC
#   always boots cleanly even if the drive is unplugged.
# - Auto-detects existing `movies`/`Movies` and `series`/`Series` folders on the drive
#   (so previously downloaded media is preserved and indexed automatically!) without
#   touching any other personal folders on the drive.
# - Shares the drive via Samba (`\\batyah-server\ExternalMedia`) for PC & laptop access.
# - Automatically updates smart-media's mapped folders via `/api/local/folders` and runs a scan.
#
# Usage (run with sudo on NUC):
#   sudo ./scripts/setup_external_hdd_smb.sh /dev/sdb2 [/mnt/external-media]
set -euo pipefail

DEVICE="${1:-}"
MOUNT_POINT="${2:-/mnt/external-media}"
OWNER_USER="${SUDO_USER:-misgav}"

if [[ -z "$DEVICE" ]]; then
  echo "Usage: sudo $0 <device-partition> [mount_point]"
  echo ""
  echo "Available block devices:"
  lsblk -o NAME,SIZE,FSTYPE,LABEL,UUID,MOUNTPOINT,MODEL
  exit 1
fi

if [[ $EUID -ne 0 ]]; then
  echo "ERROR: Please run with sudo."
  exit 1
fi

UUID=$(blkid -s UUID -o value "$DEVICE")
FSTYPE=$(blkid -s TYPE -o value "$DEVICE")
if [[ -z "$UUID" || -z "$FSTYPE" ]]; then
  echo "ERROR: Could not detect UUID/filesystem on $DEVICE"
  exit 1
fi

echo "Detected $DEVICE: UUID=$UUID FSTYPE=$FSTYPE"
mkdir -p "$MOUNT_POINT"

# Build safe fstab options (nofail + 5s timeout guarantees NUC boots even if HDD is unplugged!)
UID_NUM=$(id -u "$OWNER_USER")
GID_NUM=$(id -g "$OWNER_USER")
FSTAB_TYPE="$FSTYPE"
case "$FSTYPE" in
  ntfs|ntfs3)
    if command -v ntfs-3g >/dev/null 2>&1; then
      FSTAB_TYPE="ntfs-3g"
      FSTAB_OPTS="defaults,nofail,x-systemd.device-timeout=5,uid=${UID_NUM},gid=${GID_NUM},umask=002,windows_names"
    else
      FSTAB_TYPE="ntfs3"
      FSTAB_OPTS="defaults,nofail,x-systemd.device-timeout=5,uid=${UID_NUM},gid=${GID_NUM},umask=002"
    fi
    ;;
  exfat)
    FSTAB_OPTS="defaults,nofail,x-systemd.device-timeout=5,uid=${UID_NUM},gid=${GID_NUM},umask=002"
    ;;
  *)
    FSTAB_OPTS="defaults,nofail,noatime,x-systemd.device-timeout=5"
    ;;
esac

if ! grep -q "$UUID" /etc/fstab; then
  cp /etc/fstab "/etc/fstab.bak.$(date +%Y%m%d%H%M%S)"
  echo "UUID=$UUID $MOUNT_POINT $FSTAB_TYPE $FSTAB_OPTS 0 2" >> /etc/fstab
  echo "Added safe nofail automount entry ($FSTAB_TYPE) to /etc/fstab"
else
  echo "UUID=$UUID already present in /etc/fstab — skipping fstab edit."
fi

systemctl daemon-reload || true
if ! mountpoint -q "$MOUNT_POINT"; then
  mount "$MOUNT_POINT" || mount -t "$FSTAB_TYPE" -o "$FSTAB_OPTS" "$DEVICE" "$MOUNT_POINT"
fi

echo ""
echo "Mounted $DEVICE at $MOUNT_POINT:"
df -h "$MOUNT_POINT"
echo "Top-level folders on drive:"
ls -la "$MOUNT_POINT"

# Auto-detect existing movies & series folders (case-insensitive) — NEVER touch personal folders!
find_existing_dir() {
  local base="$1"
  local target_lower="$2"
  local d
  for d in "$base"/*; do
    [[ -d "$d" ]] || continue
    local bname
    bname=$(basename "$d")
    if [[ "${bname,,}" == "$target_lower" ]]; then
      echo "$d"
      return 0
    fi
  done
  return 1
}

MOVIES_DIR=$(find_existing_dir "$MOUNT_POINT" "movies" || true)
SERIES_DIR=$(find_existing_dir "$MOUNT_POINT" "series" || find_existing_dir "$MOUNT_POINT" "tv" || find_existing_dir "$MOUNT_POINT" "tv shows" || true)

if [[ -z "$MOVIES_DIR" ]]; then
  MOVIES_DIR="$MOUNT_POINT/movies"
  mkdir -p "$MOVIES_DIR"
  echo "Created movies folder: $MOVIES_DIR"
else
  echo "Found existing movies folder: $MOVIES_DIR"
fi

if [[ -z "$SERIES_DIR" ]]; then
  SERIES_DIR="$MOUNT_POINT/series"
  mkdir -p "$SERIES_DIR"
  echo "Created series folder: $SERIES_DIR"
else
  echo "Found existing series folder: $SERIES_DIR"
fi

# Configure Samba (SMB) network share for Windows PC & Laptop
if ! command -v smbd >/dev/null 2>&1; then
  echo ""
  echo "Installing Samba (SMB network share)..."
  apt-get update -qq && apt-get install -y -qq samba
fi

SMB_CONF="/etc/samba/smb.conf"
if ! grep -q "^\[ExternalMedia\]" "$SMB_CONF"; then
  cp "$SMB_CONF" "${SMB_CONF}.bak.$(date +%Y%m%d%H%M%S)"
  cat >> "$SMB_CONF" <<EOF

[ExternalMedia]
   comment = NUC External Hard Drive (Shared Network Drive)
   path = $MOUNT_POINT
   browseable = yes
   read only = no
   valid users = $OWNER_USER
   create mask = 0664
   directory mask = 0775
EOF
  echo "Added [ExternalMedia] SMB share to $SMB_CONF"
fi

echo ""
echo "Set Samba password for user '$OWNER_USER' (for connecting from Windows/Mac):"
smbpasswd -a "$OWNER_USER"
systemctl enable --now smbd

# Automatically wire smart-media mapped folders & trigger local index scan!
if curl -s http://127.0.0.1:8088/api/local/storage >/dev/null 2>&1; then
  echo ""
  echo "Updating smart-media mapped folders..."
  curl -s -X POST http://127.0.0.1:8088/api/local/folders \
    -H "Content-Type: application/json" \
    -d "{\"movies_dir\":\"$MOVIES_DIR\",\"series_dir\":\"$SERIES_DIR\"}"
  echo ""
  echo "Scanning existing movies & series into smart-media local index (ffprobe validation)..."
  curl -s -X POST http://127.0.0.1:8088/api/local/scan \
    -H "Content-Type: application/json" \
    -d '{"force":false}'
  echo ""
fi

echo ""
echo "=== DONE! ==="
echo "1. Windows Network Share: \\\\batyah-server\\ExternalMedia (user: $OWNER_USER)"
echo "2. smart-media Movies folder: $MOVIES_DIR"
echo "3. smart-media Series folder: $SERIES_DIR"
