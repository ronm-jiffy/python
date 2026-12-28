import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  NO_ALERT_SENTINEL,
  addJob,
  deleteChatJobByIndex,
  isSilentJobResponse,
  listChatJobs,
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
