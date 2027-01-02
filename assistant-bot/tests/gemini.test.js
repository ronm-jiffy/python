import test from "node:test";
import assert from "node:assert/strict";
import {
  getCandidateModels,
  isRetryableModelError,
  markModelCooldown,
  resetAllModelCooldowns,
  selectToolsForContext,
} from "../src/gemini.js";

test("isRetryableModelError treats 429, 503, AbortError, and undici HeadersTimeout as retryable", () => {
  assert.equal(isRetryableModelError({ status: 429 }), true);
  assert.equal(isRetryableModelError({ status: 503 }), true);
  assert.equal(isRetryableModelError({ name: "AbortError", message: "aborted" }), true);
  assert.equal(
    isRetryableModelError({
      message: "fetch failed",
      cause: { code: "UND_ERR_HEADERS_TIMEOUT" },
    }),
    true
  );
  assert.equal(isRetryableModelError({ status: 400, message: "Bad request" }), false);
});

test("model cooldown circuit breaker moves failing models to the back of candidates", () => {
  resetAllModelCooldowns();
  const base = getCandidateModels("gemini-helium");
  assert.equal(base[0], "gemini-helium");

  markModelCooldown("gemini-helium", "429", 60000);
  markModelCooldown("gemini-3.6-flash", "timeout", 60000);
  const after = getCandidateModels("gemini-helium");
  assert.equal(after[0], "gemini-3.5-flash-lite");
  assert.equal(after[after.length - 1], "gemini-3.6-flash");
  resetAllModelCooldowns();
});

test("selectToolsForContext keeps payload lean and loads only matching domain tools", () => {
  const emptyState = { chatId: "test-routing", history: [] };

  const homeSel = selectToolsForContext("תדליק את האור החרגול", emptyState);
  assert.ok(homeSel.activeDomains.has("smart_home"));
  assert.ok(homeSel.tools.some((t) => t.name === "shelly_control"));
  assert.ok(!homeSel.tools.some((t) => t.name === "sheet_create"));
  assert.ok(homeSel.tools.length < 25);

  const calSel = selectToolsForContext("מה יש לנו ביומן השבוע?", emptyState);
  assert.ok(calSel.activeDomains.has("calendar"));
  assert.ok(calSel.tools.some((t) => t.name === "calendar_list_events"));
  assert.ok(!calSel.tools.some((t) => t.name === "shelly_control"));

  const jobsSel = selectToolsForContext("הצג את רשימת הפעולות המתוזמנות", emptyState);
  assert.ok(jobsSel.activeDomains.has("jobs"));
  assert.ok(jobsSel.tools.some((t) => t.name === "list_jobs"));
  assert.ok(jobsSel.tools.some((t) => t.name === "list_reminders"));

  const plainSel = selectToolsForContext("מה נשמע?", emptyState);
  assert.equal(plainSel.activeDomains.size, 0);
  assert.ok(plainSel.tools.length <= 10);
});
