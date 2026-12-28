import test from "node:test";
import assert from "node:assert/strict";
import {
  buildEventTimePayload,
  formatEventSummary,
  formatEventsListMarkdown,
} from "../src/calendar.js";

test("buildEventTimePayload handles timed events with default +1h end", () => {
  const res = buildEventTimePayload({
    startIso: "2026-12-30T17:00:00+02:00",
  });
  assert.equal(res.start.dateTime, "2026-12-30T17:00:00+02:00");
  assert.equal(Date.parse(res.end.dateTime) - Date.parse(res.start.dateTime), 3600000);
});

test("buildEventTimePayload handles all-day events with exclusive next-day end", () => {
  const res = buildEventTimePayload({
    startIso: "2026-12-30",
    allDay: true,
  });
  assert.deepEqual(res, {
    start: { date: "2026-12-30" },
    end: { date: "2026-12-31" },
  });
});

test("formatEventSummary and formatEventsListMarkdown render cleanly", () => {
  const ev = formatEventSummary({
    id: "evt-1",
    summary: "מסיבת סיום בגן",
    start: { dateTime: "2026-12-30T17:00:00+02:00" },
    end: { dateTime: "2026-12-30T18:30:00+02:00" },
    location: "גן יקינטון",
  });
  assert.equal(ev.allDay, false);
  assert.equal(ev.location, "גן יקינטון");

  const md = formatEventsListMarkdown([ev], "📅 **אירועים קרובים**");
  assert.ok(md.includes("**מסיבת סיום בגן**"));
  assert.ok(md.includes("📍 גן יקינטון"));

  const emptyMd = formatEventsListMarkdown([], "📅 **אירועים קרובים**");
  assert.ok(emptyMd.includes("אין אירועים"));
});
