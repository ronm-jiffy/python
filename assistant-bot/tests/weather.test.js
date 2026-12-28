import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LOCATION,
  describeWmoCode,
  normalizeLocationKey,
  resolveLocation,
} from "../src/weather.js";

test("DEFAULT_LOCATION defaults to Pardes Hanna-Karkur", () => {
  assert.equal(DEFAULT_LOCATION, "פרדס חנה-כרכור");
});

test("normalizeLocationKey normalizes Hebrew quotes, hyphens, and spaces", () => {
  assert.equal(normalizeLocationKey("פרדס חנה-כרכור"), "פרדס חנה כרכור");
  assert.equal(normalizeLocationKey('  ת"א  '), "תא");
  assert.equal(normalizeLocationKey("Pardes Hanna-Karkur"), "pardes hanna karkur");
});

test("resolveLocation resolves built-in Israeli cities without network", async () => {
  const ph = await resolveLocation("");
  assert.equal(ph.name, "פרדס חנה-כרכור");
  assert.equal(ph.source, "builtin");
  assert.ok(ph.lat > 32 && ph.lat < 33);

  const phShort = await resolveLocation("פרדס חנה");
  assert.equal(phShort.name, "פרדס חנה-כרכור");

  const tlv = await resolveLocation("תל אביב");
  assert.equal(tlv.name, "תל אביב-יפו");
});

test("describeWmoCode maps rain and clear codes to Hebrew", () => {
  assert.ok(describeWmoCode(0).includes("בהיר"));
  assert.ok(describeWmoCode(63).includes("גשם"));
  assert.ok(describeWmoCode(95).includes("רעמים"));
});
