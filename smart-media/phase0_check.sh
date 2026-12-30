#!/usr/bin/env bash
# Phase 0 Infrastructure, Network & Audio-Only Remux Check for Intel NUC (Ubuntu Server 24.04)
# Usage: bash phase0_check.sh [TV_IP] [TV_MAC]

set -u

TV_IP="${1:-10.0.1.197}"
TV_MAC="${2:-4C-C9-5E-F6-B6-C1}"

echo "============================================================"
echo " smart-media Phase 0 Check ($(date -Iseconds))"
echo " Host: $(hostname) | Target TV: ${TV_IP} (${TV_MAC})"
echo "============================================================"

# Detect primary wired/default-route interface
IFACE=$(ip route get "${TV_IP}" 2>/dev/null | awk '{for(i=1;i<=NF;i++) if($i=="dev") {print $(i+1); exit}}')
if [ -z "${IFACE}" ]; then
  IFACE=$(ip -br link | awk '$2=="UP" && $1!="lo" {print $1; exit}')
fi

echo ""
echo "=== [1/7] Network Interfaces & Link Speed (iface: ${IFACE}) ==="
ip -br link
if command -v ethtool >/dev/null 2>&1; then
  sudo -n ethtool "${IFACE}" 2>/dev/null || ethtool "${IFACE}" 2>&1 | grep -iE "Speed|Duplex|Link detected|Auto-negotiation|Port" || true
else
  echo "WARN: ethtool is not installed (install with: sudo apt-get install -y ethtool)"
  if [ -r "/sys/class/net/${IFACE}/speed" ]; then
    echo "sysfs speed: $(cat /sys/class/net/${IFACE}/speed 2>/dev/null)Mb/s | duplex: $(cat /sys/class/net/${IFACE}/duplex 2>/dev/null)"
  fi
fi

echo ""
echo "=== [2/7] Cable Errors / CRC / Drops (${IFACE}) ==="
ip -s link show "${IFACE}"
if command -v ethtool >/dev/null 2>&1; then
  (sudo -n ethtool -S "${IFACE}" 2>/dev/null || ethtool -S "${IFACE}" 2>/dev/null) | grep -iE "err|drop|crc|fail|miss|coll" | head -n 40 || echo "(ethtool -S unavailable or requires sudo)"
fi

echo ""
echo "=== [3/7] Latency & Packet Loss to TV (${TV_IP}) ==="
ping -c 100 -i 0.2 "${TV_IP}" || echo "WARN: Ping failed (is TV powered on?)"

echo ""
echo "=== [4/7] Samsung Local API v2 (http://${TV_IP}:8001/api/v2/) ==="
if curl -s --max-time 4 "http://${TV_IP}:8001/api/v2/" | python3 -m json.tool 2>/dev/null; then
  echo "API v2 OK"
else
  echo "WARN: TV API v2 unreachable on ${TV_IP}:8001 (TV may be in standby)"
fi

echo ""
echo "=== [5/7] Multicast / SSDP (UPnP AVTransport:1) from NUC ==="
python3 - <<'PY'
import socket
msg = (
    "M-SEARCH * HTTP/1.1\r\n"
    "HOST: 239.255.255.250:1900\r\n"
    'MAN: "ssdp:discover"\r\n'
    "MX: 2\r\n"
    "ST: urn:schemas-upnp-org:service:AVTransport:1\r\n\r\n"
).encode()
sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
sock.settimeout(3.0)
sock.sendto(msg, ("239.255.255.250", 1900))
found = []
try:
    while True:
        data, addr = sock.recvfrom(4096)
        text = data.decode("utf-8", errors="replace")
        loc = next((l.split(":",1)[1].strip() for l in text.splitlines() if l.lower().startswith("location:")), "")
        srv = next((l.split(":",1)[1].strip() for l in text.splitlines() if l.lower().startswith("server:")), "")
        if loc and loc not in [f[1] for f in found]:
            found.append((addr[0], loc, srv))
except socket.timeout:
    pass
finally:
    sock.close()
if not found:
    print("FAIL: No SSDP AVTransport devices discovered from NUC!")
else:
    for ip, loc, srv in found:
        print(f"OK: {ip} -> {loc} ({srv})")
PY

echo ""
echo "=== [6/7] NUC CPU, RAM & FFmpeg ==="
lscpu | grep -E "Model name|CPU\(s\):|Thread|Core" || true
free -h
if command -v ffmpeg >/dev/null 2>&1; then
  ffmpeg -version | head -n 3
else
  echo "WARN: ffmpeg is not installed (install with: sudo apt-get install -y ffmpeg)"
fi

echo ""
echo "=== [7/7] Benchmark: Audio-Only Remux (-c:v copy -c:a eac3 -b:a 640k) ==="
if command -v ffmpeg >/dev/null 2>&1; then
  TMP_MKV="/tmp/smart_media_phase0_test.mkv"
  echo "Generating 30s synthetic 4K-like (3840x2160) H.265 + 5.1 PCM/FLAC test MKV..."
  ffmpeg -nostdin -hide_banner -loglevel error -y \
    -f lavfi -i "testsrc2=size=3840x2160:rate=24:duration=30" \
    -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=30" \
    -af "pan=5.1(side)|FL=c0|FR=c0|FC=c0|LFE=c0|SL=c0|SR=c0" \
    -c:v libx264 -preset ultrafast -crf 35 -c:a flac \
    "${TMP_MKV}"
  ls -lh "${TMP_MKV}"
  echo "Running Audio-Only Remux (30s 4K video copy + 5.1 -> E-AC3 640k)..."
  /usr/bin/time -f "Elapsed: %es | User: %Us | Sys: %Ss | CPU: %P" \
    ffmpeg -nostdin -hide_banner -y -i "${TMP_MKV}" -c:v copy -c:a eac3 -b:a 640k -f mpegts /dev/null 2>&1 \
    | grep -E "speed=|Elapsed:|Error|Invalid" || true
  rm -f "${TMP_MKV}"
else
  echo "SKIP: ffmpeg not installed."
fi

echo ""
echo "============================================================"
echo " Phase 0 Check Complete"
echo "============================================================"
