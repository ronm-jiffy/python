import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_FIREPLACE_ATTEMPTS,
  buildFollowUpOffsetsSec,
  canonicalizeTuyaPath,
  computeTuyaSignature,
  formatTuyaSummaryMarkdown,
  getFireplaceIntervalSec,
  isFireplaceTurnOffScene,
  isFireplaceTurnOnScene,
} from "../src/tuya.js";

test("canonicalizeTuyaPath sorts query parameters alphabetically", () => {
  assert.equal(
    canonicalizeTuyaPath("/v1.0/devices?size=50&grant_type=1&a=2"),
    "/v1.0/devices?a=2&grant_type=1&size=50"
  );
  assert.equal(canonicalizeTuyaPath("/v1.0/homes/123/scenes"), "/v1.0/homes/123/scenes");
});

test("computeTuyaSignature produces deterministic 64-char uppercase HMAC-SHA256", () => {
  const sig = computeTuyaSignature({
    accessId: "test_client",
    accessSecret: "test_secret",
    accessToken: "",
    timestamp: "1700000000000",
    method: "GET",
    pathWithQuery: "/v1.0/token?grant_type=1",
    bodyStr: "",
  });
  assert.equal(sig.length, 64);
  assert.match(sig, /^[0-9A-F]{64}$/);
});

test("formatTuyaSummaryMarkdown formats remotes and scenes cleanly", () => {
  const md = formatTuyaSummaryMarkdown({
    remotes: [
      { name: "קמין", keys: [{ keyName: "Power" }, { keyName: "Temp+" }] },
    ],
    scenes: [{ name: "פתח פרגולה" }],
  });
  assert.ok(md.includes("🎮 **קמין**"));
  assert.ok(md.includes("⚡ **פתח פרגולה**"));
});

test("fireplace ignition rule defaults to 2 attempts @ 45s and computes multi-attempt offsets", () => {
  assert.equal(DEFAULT_FIREPLACE_ATTEMPTS, 2);
  assert.equal(getFireplaceIntervalSec(), 45);
  assert.deepEqual(buildFollowUpOffsetsSec(1, 45), []);
  assert.deepEqual(buildFollowUpOffsetsSec(2, 45), [45]);
  assert.deepEqual(buildFollowUpOffsetsSec(3, 45), [45, 90]);
  assert.equal(isFireplaceTurnOnScene("Turn on fireplace"), true);
  assert.equal(isFireplaceTurnOnScene("turn off fireplace"), false);
  assert.equal(isFireplaceTurnOffScene("turn off fireplace"), true);
  assert.equal(isFireplaceTurnOffScene("open the pergola"), false);
});
