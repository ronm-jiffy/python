import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  NO_ALERT_SENTINEL,
  addJob,
  deleteChatJobByIndex,
  isJobExpired,
  isSilentJobResponse,
  listChatJobs,
  parseStopAt,
  toggleChatJobByIndex,
  validateCronExpression,
} from "../src/jobs.js";

test("validateCronExpression accepts valid daily/weekly crons and rejects over-polling", () => {
  const daily = validateCronExpression("0 18 * * *");
  assert.equal(daily.ok, true);
  assert.ok(daily.nextRunIso);

  const weekly = validateCronExpression("30 7 * * 0-4");
  assert.equal(weekly.ok, true);

  const everyMinute = validateCronExpression("* * * * *");
  assert.equal(everyMinute.ok, false);
  assert.ok(everyMinute.error.includes("too frequent"));

  const every5Min = validateCronExpression("*/5 * * * *");
  assert.equal(every5Min.ok, false);

  const badFields = validateCronExpression("0 18 * *");
  assert.equal(badFields.ok, false);
});

test("isSilentJobResponse detects NO_ALERT sentinel cleanly", () => {
  assert.equal(isSilentJobResponse(NO_ALERT_SENTINEL), true);
  assert.equal(isSilentJobResponse(`  ${NO_ALERT_SENTINEL}  `), true);
  assert.equal(isSilentJobResponse(""), true);
  assert.equal(isSilentJobResponse("יורד גשם מחר! להכניס כביסה."), false);
});

test("jobs CRUD lifecycle works per chat", () => {
  const testChatId = `test-jobs-${Date.now()}`;
  const jobsFile = path.resolve("data", "jobs.json");
  const hadFile = fs.existsSync(jobsFile);
  const backup = hadFile ? fs.readFileSync(jobsFile, "utf8") : null;

  try {
    const created = addJob(testChatId, {
      name: "בדיקת גשם לכביסה",
      cron: "0 18 * * *",
      prompt: "בדוק אם צפוי גשם מחר בפרדס חנה-כרכור",
      onlyNotifyIfTriggered: true,
      author: "Ron",
    });
    assert.equal(created.name, "בדיקת גשם לכביסה");
    assert.equal(created.enabled, true);

    const listed = listChatJobs(testChatId);
    assert.equal(listed.length, 1);

    const paused = toggleChatJobByIndex(testChatId, 1, false);
    assert.equal(paused.enabled, false);

    const deleted = deleteChatJobByIndex(testChatId, 1);
    assert.equal(deleted.id, created.id);
    assert.equal(listChatJobs(testChatId).length, 0);
  } finally {
    if (hadFile && backup !== null) {
      fs.writeFileSync(jobsFile, backup, "utf8");
    } else if (fs.existsSync(jobsFile)) {
      fs.unlinkSync(jobsFile);
    }
  }
});

test("stopAt supports date-only YYYY-MM-DD and ISO timestamps and stops expired jobs", () => {
  const empty = parseStopAt(null);
  assert.equal(empty.ok, true);
  assert.equal(empty.stopAtIso, null);

  const dateOnly = parseStopAt("2030-01-08");
  assert.equal(dateOnly.ok, true);
  assert.ok(dateOnly.stopAtIso);

  const invalid = parseStopAt("not-a-date");
  assert.equal(invalid.ok, false);

  const past = validateCronExpression("10 7 * * 0-5", { stopAt: "2020-01-01" });
  assert.equal(past.ok, false);
  assert.ok(past.error.includes("future"));

  const valid = validateCronExpression("10 7 * * 0-5", { stopAt: "2030-01-08" });
  assert.equal(valid.ok, true);
  assert.ok(valid.stopAtIso);
  assert.ok(valid.stopAtLocal);

  assert.equal(isJobExpired({ stopAtIso: "2020-01-01T00:00:00.000Z" }), true);
  assert.equal(isJobExpired({ stopAtIso: "2030-01-08T21:59:59.000Z" }), false);
  assert.equal(isJobExpired({}), false);

  const testChatId = `test-stopat-${Date.now()}`;
  const jobsFile = path.resolve("data", "jobs.json");
  const hadFile = fs.existsSync(jobsFile);
  const backup = hadFile ? fs.readFileSync(jobsFile, "utf8") : null;

  try {
    const created = addJob(testChatId, {
      name: "פתיחת תריסים",
      cron: "10 7 * * 0-5",
      prompt: "פתח תריסים",
      onlyNotifyIfTriggered: false,
      stopAt: "2030-01-08",
    });
    assert.ok(created.stopAtIso);
    assert.ok(created.stopAtLocal);
    assert.equal(created.expired, false);

    const listed = listChatJobs(testChatId);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].stopAtIso, created.stopAtIso);
    assert.equal(listed[0].expired, false);

    const allListed = listChatJobs("some-other-admin-chat", { allChats: true });
    assert.ok(allListed.some((j) => j.id === created.id && j.chatTitle));
  } finally {
    if (hadFile && backup !== null) {
      fs.writeFileSync(jobsFile, backup, "utf8");
    } else if (fs.existsSync(jobsFile)) {
      fs.unlinkSync(jobsFile);
    }
  }
});
