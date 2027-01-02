import fs from "node:fs";
import path from "node:path";
import { sendFormattedMarkdown } from "./telegramFormat.js";
import { getChatTitlesMap, writeJsonAtomic } from "./storage.js";

const DATA_DIR = path.resolve("data");
const REMINDERS_FILE = path.join(DATA_DIR, "reminders.json");
export const TIMEZONE = process.env.TIMEZONE || "Asia/Jerusalem";

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadAllReminders() {
  ensureDataDir();
  if (!fs.existsSync(REMINDERS_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(REMINDERS_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error("Failed to load reminders:", err.message);
    return [];
  }
}

function saveAllReminders(list) {
  ensureDataDir();
  writeJsonAtomic(REMINDERS_FILE, list);
}

export function formatLocalDateTime(isoString) {
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return isoString;
  return new Intl.DateTimeFormat("he-IL", {
    timeZone: TIMEZONE,
    dateStyle: "short",
    timeStyle: "short",
  }).format(date);
}

export function getNowLocalDescription() {
  const now = new Date();
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZoneName: "shortOffset",
  }).format(now);
  return `${formatted} (${TIMEZONE}, UTC: ${now.toISOString()})`;
}

export function listChatReminders(chatId, { allChats = false } = {}) {
  const titles = allChats ? getChatTitlesMap() : null;
  return loadAllReminders()
    .filter((r) => allChats || String(r.chatId) === String(chatId))
    .sort((a, b) => Date.parse(a.dueAtIso) - Date.parse(b.dueAtIso))
    .map((r) =>
      allChats
        ? { ...r, chatTitle: titles.get(String(r.chatId)) || String(r.chatId) }
        : r
    );
}

export function addReminder(chatId, text, dueAtIso, author = "", extra = {}) {
  const ts = Date.parse(dueAtIso);
  if (Number.isNaN(ts)) {
    throw new Error("Invalid due_at_iso timestamp format.");
  }
  if (ts < Date.now() - 30000) {
    throw new Error("Reminder time is in the past.");
  }

  const all = loadAllReminders();
  const reminder = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    chatId: String(chatId),
    text: text.trim(),
    dueAtIso: new Date(ts).toISOString(),
    author,
    ...(extra?.action ? { action: extra.action } : {}),
    createdAt: new Date().toISOString(),
  };
  all.push(reminder);
  saveAllReminders(all);
  return reminder;
}

export function cancelChatReminderByIndex(
  chatId,
  oneBasedIndex,
  { allChats = false } = {}
) {
  const chatReminders = listChatReminders(chatId, { allChats });
  const idx = oneBasedIndex - 1;
  if (idx < 0 || idx >= chatReminders.length) {
    return null;
  }
  const target = chatReminders[idx];
  const remaining = loadAllReminders().filter((r) => r.id !== target.id);
  saveAllReminders(remaining);
  return target;
}

export function popDueReminders() {
  const now = Date.now();
  const all = loadAllReminders();
  const due = [];
  const future = [];

  for (const r of all) {
    const ts = Date.parse(r.dueAtIso);
    if (!Number.isNaN(ts) && ts <= now) {
      due.push(r);
    } else {
      future.push(r);
    }
  }

  if (due.length > 0) {
    saveAllReminders(future);
  }
  return due;
}

export function startReminderLoop(bot, actionExecutor = null) {
  const check = async () => {
    try {
      const due = popDueReminders();
      for (const r of due) {
        const who = r.author ? ` (נקבע ע״י ${r.author})` : "";
        if (r.action && typeof actionExecutor === "function") {
          try {
            const res = await actionExecutor(r.action);
            const ok = res?.ok !== false;
            const statusMsg = ok
              ? `⚡ **בוצעה פעולה מתוזמנת**${who}:\n${r.text}`
              : `⚠️ **פעולה מתוזמנת נכשלה**${who}:\n${r.text}\n(${res?.error || "שגיאה לא ידועה"})`;
            await sendFormattedMarkdown(
              (chunk, opts) => bot.api.sendMessage(r.chatId, chunk, opts),
              statusMsg
            );
          } catch (err) {
            console.error(`Failed scheduled action ${r.id}:`, err.message);
            await sendFormattedMarkdown(
              (chunk, opts) => bot.api.sendMessage(r.chatId, chunk, opts),
              `⚠️ **שגיאה בפעולה מתוזמנת**${who}:\n${r.text}\n(${err.message})`
            ).catch(() => {});
          }
          continue;
        }

        try {
          await sendFormattedMarkdown(
            (chunk, opts) => bot.api.sendMessage(r.chatId, chunk, opts),
            `⏰ **תזכורת**${who}:\n${r.text}`
          );
        } catch (err) {
          console.error(`Failed to send reminder ${r.id} to ${r.chatId}:`, err.message);
        }
      }
    } catch (err) {
      console.error("Reminder loop error:", err.message);
    }
  };

  // Run once shortly after startup, then every 15 seconds
  setTimeout(check, 5000);
  setInterval(check, 15000);
}
