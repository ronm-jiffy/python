#!/usr/bin/env bash
set -u
TV_IP="${1:-10.0.1.197}"
TV_MAC="${2:-4C-C9-5E-F6-B6-C1}"

echo "=== [WoL] Waking TV ${TV_IP} (${TV_MAC}) from NUC ==="
python3 - "${TV_MAC}" <<'PY'
import socket, sys
mac_hex = sys.argv[1].replace(":", "").replace("-", "")
pkt = b"\xff" * 6 + bytes.fromhex(mac_hex) * 16
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
s.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
for _ in range(3):
    for ip in ("10.0.1.255", "255.255.255.255"):
        for port in (9, 7):
            s.sendto(pkt, (ip, port))
s.close()
print("WoL magic packets sent from NUC.")
PY

echo "Waiting 8s for TV to boot..."
sleep 8

echo ""
echo "=== [API v2] http://${TV_IP}:8001/api/v2/ ==="
curl -s --max-time 5 "http://${TV_IP}:8001/api/v2/" | python3 -m json.tool | grep -E '"name"|"modelName"|"OS"|"PowerState"|"networkType"|"wifiMac"|"resolution"' || echo "API v2 unreachable"

echo ""
echo "=== [SSDP] M-SEARCH from NUC ==="
python3 - <<'PY'
import socket
msg = (
    "M-SEARCH * HTTP/1.1\r\n"
    "HOST: 239.255.255.250:1900\r\n"
    'MAN: "ssdp:discover"\r\n'
    "MX: 2\r\n"
    "ST: urn:schemas-upnp-org:service:AVTransport:1\r\n\r\n"
).encode()
s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
s.settimeout(3.0)
s.sendto(msg, ("239.255.255.250", 1900))
seen = set()
try:
    while True:
        data, addr = s.recvfrom(4096)
        text = data.decode("utf-8", errors="replace")
        loc = next((l.split(":", 1)[1].strip() for l in text.splitlines() if l.lower().startswith("location:")), "")
        srv = next((l.split(":", 1)[1].strip() for l in text.splitlines() if l.lower().startswith("server:")), "")
        if loc and loc not in seen:
            seen.add(loc)
            print(f"OK: {addr[0]} -> {loc} ({srv})")
except socket.timeout:
    pass
finally:
    s.close()
PY

echo ""
echo "=== [PING] 100 packets (-i 0.2) from NUC to ${TV_IP} ==="
ping -c 100 -i 0.2 -q "${TV_IP}"
