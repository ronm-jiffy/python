import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  addReminder,
  cancelChatReminderByIndex,
  listChatReminders,
} from "../src/reminders.js";

test("addReminder persists smart-home scheduled action payload and supports cancel", () => {
  const testChatId = `test-rem-${Date.now()}`;
  const remFile = path.resolve("data", "reminders.json");
  const hadFile = fs.existsSync(remFile);
  const backup = hadFile ? fs.readFileSync(remFile, "utf8") : null;

  try {
    const due = new Date(Date.now() + 40 * 60 * 1000).toISOString();
    const created = addReminder(
      testChatId,
      "כיבוי אוטומטי: Boiler (40 דק׳)",
      due,
      "Ron",
      {
        action: {
          type: "shelly_control",
          params: { deviceQuery: "10.0.0.109", action: "pulse", channel: 0 },
        },
      }
    );

    assert.equal(created.action.type, "shelly_control");
    assert.equal(created.action.params.action, "pulse");

    const listed = listChatReminders(testChatId);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].action.params.deviceQuery, "10.0.0.109");

    const cancelled = cancelChatReminderByIndex(testChatId, 1);
    assert.equal(cancelled.id, created.id);
    assert.equal(listChatReminders(testChatId).length, 0);
  } finally {
    if (hadFile && backup !== null) {
      fs.writeFileSync(remFile, backup, "utf8");
    } else if (fs.existsSync(remFile)) {
      fs.unlinkSync(remFile);
    }
  }
});
