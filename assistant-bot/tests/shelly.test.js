import test from "node:test";
import assert from "node:assert/strict";
import {
  buildDigestAuthHeader,
  expandIpRange,
  matchShellyDevices,
  normalizeMac,
  parseDigestChallenge,
} from "../src/shelly.js";

test("expandIpRange expands ranges and individual IPs cleanly", () => {
  const ips = expandIpRange("10.0.0.100-103, 10.0.0.120");
  assert.deepEqual(ips, [
    "10.0.0.100",
    "10.0.0.101",
    "10.0.0.102",
    "10.0.0.103",
    "10.0.0.120",
  ]);
});

test("normalizeMac extracts 12-hex uppercase MAC from Shelly IDs", () => {
  assert.equal(normalizeMac("shellyplus2pm-c049ef87bad0"), "C049EF87BAD0");
  assert.equal(normalizeMac("c0:49:ef:87:ba:d0"), "C049EF87BAD0");
});

test("parseDigestChallenge and buildDigestAuthHeader handle Gen2 and Gen4 SHA-256 Digest", () => {
  const challenge = parseDigestChallenge(
    'Digest qop="auth", realm="shelly2pmg4-98a3167a8250", nonce="E0iSzmsTr8RjoDJr9w3he2ZUXYiygv+CovWr8n7It5MeCPp8fmQWht7Jo4M=", algorithm=SHA-256'
  );
  assert.equal(challenge.realm, "shelly2pmg4-98a3167a8250");
  assert.equal(challenge.algorithm, "SHA-256");

  const header = buildDigestAuthHeader({
    username: "admin",
    password: "secret",
    challenge,
  });
  assert.ok(header.startsWith('Digest username="admin"'));
  assert.ok(header.includes('realm="shelly2pmg4-98a3167a8250"'));
  assert.ok(header.includes("algorithm=SHA-256"));
  assert.ok(/response="[0-9a-f]{64}"/.test(header));
});

test("matchShellyDevices matches by Hebrew room, name, category, IP, and typos", () => {
  const devices = [
    { ip: "10.0.0.101", id: "d1", name: "תריס מטבח", room: "מטבח", profile: "cover", channels: [] },
    { ip: "10.0.0.104", id: "d2", name: "תריס סלון", room: "סלון", profile: "cover", channels: [] },
    { ip: "10.0.0.109", id: "d3", name: "דוד", room: "אמבטיה", profile: "switch", channels: [] },
    { ip: "10.0.0.103", id: "d4", name: "Circular Light", room: "סלון", profile: "switch", channels: [] },
  ];

  assert.equal(matchShellyDevices(devices, "10.0.0.109").length, 1);
  assert.equal(matchShellyDevices(devices, "דוד")[0].ip, "10.0.0.109");
  assert.equal(matchShellyDevices(devices, "כל התריסים").length, 2);
  assert.equal(matchShellyDevices(devices, "תריס סלון")[0].ip, "10.0.0.104");
  assert.equal(matchShellyDevices(devices, "circlar light")[0].ip, "10.0.0.103");
});
