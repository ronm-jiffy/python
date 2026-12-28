import test from "node:test";
import assert from "node:assert/strict";
import {
  canonicalizeTuyaPath,
  computeTuyaSignature,
  formatTuyaSummaryMarkdown,
  getFireplaceSecondTriggerSec,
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

test("fireplace double-ignition rule helpers match on/off scenes and default to 30s", () => {
  assert.equal(getFireplaceSecondTriggerSec(), 30);
  assert.equal(isFireplaceTurnOnScene("Turn on fireplace"), true);
  assert.equal(isFireplaceTurnOnScene("turn off fireplace"), false);
  assert.equal(isFireplaceTurnOffScene("turn off fireplace"), true);
  assert.equal(isFireplaceTurnOffScene("open the pergola"), false);
});
