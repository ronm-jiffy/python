import "dotenv/config";
import { Bot, InlineKeyboard } from "grammy";
import {
  addNote,
  appendHistory,
  deleteNoteByIndex,
  getGlobalUsage,
  isAdminChat,
  loadChatState,
  recordRateLimit,
  recordUsage,
  rememberLinkedFile,
  saveChatState,
  saveKnowledgeFile,
  withChatLock,
} from "./storage.js";
import {
  askGemini,
  getActiveModel,
  MODEL_PRESETS,
  resolveModelInput,
  runScheduledAgentJob,
  summarizeWhatsAppMessages,
} from "./gemini.js";
import {
  addWatchedGroupsToChat,
  ensureChatWhatsAppConfig,
  ensureWahaSessionStarted,
  fetchNewMessagesForWatchedGroups,
  getLastListedGroupByIndex,
  getWahaSessionStatus,
  listWhatsAppGroups,
  markDigestCheckpoint,
  removeWatchedGroupByIndex,
} from "./whatsapp.js";
import {
  cancelChatReminderByIndex,
  formatLocalDateTime,
  listChatReminders,
  startReminderLoop,
} from "./reminders.js";
import {
  deleteChatJobByIndex,
  listChatJobs,
  runChatJobByIndex,
  startJobsLoop,
  stopJobsLoop,
} from "./jobs.js";
import {
  extractSpreadsheetId,
  getServiceAccountEmail,
  getSpreadsheetInfo,
  isSheetsConfigured,
} from "./sheets.js";
import {
  extractDocId,
  getDocumentInfo,
  isDocsConfigured,
} from "./docs.js";
import {
  DEFAULT_CALENDAR_ID,
  formatEventsListMarkdown,
  isCalendarConfigured,
  listCalendarEvents,
  listCalendars,
} from "./calendar.js";
import {
  controlShellyDevice,
  discoverShellyDevices,
  formatHomeStatusMarkdown,
  getShellyLiveStatus,
} from "./shelly.js";
import {
  formatTuyaSummaryMarkdown,
  isTuyaConfigured,
  loadSavedTuyaState,
  syncTuyaDevices,
  triggerTuyaScene,
} from "./tuya.js";
import {
  callSmartMediaTool,
  formatTvStatusMarkdown,
  formatWatchlistMarkdown,
  listWatchlist,
} from "./smartMedia.js";
import { controlSpotifyPlayback, playSpotifyOnTv } from "./spotify.js";
import { getGoogleAuthMode } from "./googleAuth.js";
import { getProjectFolderDisplayPath } from "./googleDrive.js";
import { sendFormattedMarkdown } from "./telegramFormat.js";

const token = process.env.TELEGRAM_BOT_TOKEN;
if (!token) {
  console.error("Error: TELEGRAM_BOT_TOKEN is missing in .env");
  process.exit(1);
}

const maxHistory = Number(process.env.MAX_HISTORY_MESSAGES || 40);
const dailyRequestLimit = Number(process.env.DAILY_REQUEST_LIMIT || 250);
const dailyTokenLimit = Number(process.env.DAILY_TOKEN_LIMIT || 1000000);
const allowedUserIds = new Set(
  (process.env.ALLOWED_USER_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

const bot = new Bot(token);

function getSenderName(ctx) {
  const from = ctx.from;
  if (!from) return "משתמש";
  return [from.first_name, from.last_name].filter(Boolean).join(" ") || from.username || "משתמש";
}

function getChatTitle(ctx) {
  if (ctx.chat?.type === "private") {
    return `פרטי - ${getSenderName(ctx)}`;
  }
  return ctx.chat?.title || "קבוצה";
}

function isAllowed(ctx) {
  if (allowedUserIds.size === 0) return true;
  const userId = ctx.from?.id ? String(ctx.from.id) : "";
  return allowedUserIds.has(userId);
}

async function withLiveStatus(ctx, initialText, fn) {
  let statusMsg = null;
  try {
    statusMsg = await ctx.reply(initialText);
  } catch {
    // ignore if status message fails
  }

  const sendTyping = () => {
    ctx.replyWithChatAction("typing").catch(() => {});
  };
  sendTyping();
  const typingTimer = setInterval(sendTyping, 4000);

  try {
    return await fn();
  } finally {
    clearInterval(typingTimer);
    if (statusMsg) {
      ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id).catch(() => {});
    }
  }
}

async function sendLongReply(ctx, text, extraOptions = {}) {
  await sendFormattedMarkdown(
    (chunk, opts) => ctx.reply(chunk, opts),
    text,
    extraOptions
  );
}

function truncateButtonLabel(str, maxLen = 34) {
  const s = String(str || "").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 1)}…`;
}

function extractTrackId(opt) {
  if (!opt) return "";
  if (opt.id && /^[A-Za-z0-9]{10,32}$/.test(String(opt.id))) return String(opt.id);
  const m = String(opt.uri || "").match(/^spotify:track:([A-Za-z0-9]{10,32})$/);
  return m ? m[1] : "";
}

function buildSpotifyInlineKeyboard(spotifyChoice) {
  const options = Array.isArray(spotifyChoice?.options) ? spotifyChoice.options : [];
  const valid = options
    .map((opt) => ({ opt, id: extractTrackId(opt) }))
    .filter((x) => Boolean(x.id));
  if (valid.length === 0) return null;

  const kb = new InlineKeyboard();
  const isQueue = spotifyChoice.mode === "queue";

  if (spotifyChoice.isAlternative) {
    const code = isQueue ? "q" : "p";
    for (const { opt, id } of valid.slice(0, 2)) {
      const label = truncateButtonLabel(`🔁 ${opt.name}${opt.artists ? ` — ${opt.artists}` : ""}`, 42);
      kb.text(label, `sp:${code}:${id}`).row();
    }
    return kb;
  }

  for (const { opt, id } of valid.slice(0, 5)) {
    const mainLabel = truncateButtonLabel(
      `${isQueue ? "➕" : "▶"} ${opt.name}${opt.artists ? ` — ${opt.artists}` : ""}`,
      32
    );
    if (isQueue) {
      kb.text(mainLabel, `sp:q:${id}`).text("▶ נגן", `sp:p:${id}`).row();
    } else {
      kb.text(mainLabel, `sp:p:${id}`).text("➕ לתור", `sp:q:${id}`).row();
    }
  }
  return kb;
}

async function downloadTelegramFile(ctx, fileId) {
  const file = await ctx.api.getFile(fileId);
  const url = `https://api.telegram.org/file/bot${token}/${file.file_path}`;
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to download file from Telegram (${res.status})`);
  }
  const arrayBuffer = await res.arrayBuffer();
  return Buffer.from(arrayBuffer);
}

// Always allow /id so users can discover their IDs without exposing server paths
bot.command("id", async (ctx) => {
  const userId = ctx.from?.id;
  const chatId = ctx.chat?.id;
  await ctx.reply(`User ID: ${userId}\nChat ID: ${chatId}`);
});

// Auth guard for everything else
bot.use(async (ctx, next) => {
  if (!isAllowed(ctx)) {
    return;
  }
  await next();
});

bot.command(["start", "help"], async (ctx) => {
  await ctx.reply(
    [
      "היי! אני הסוכן המשותף שלכם (מופעל ע״י Gemini).",
      "",
      "פקודות שימושיות:",
      "• /topic <נושא> – הגדרת נושא הקבוצה (למשל: /topic טיול לפראג באפריל)",
      "• /model [שם] – הצגת המודל הפעיל או החלפת מודל (helium / flash / flash36 / lite / neon / carbon)",
      "• /search on|off – הפעלת/כיבוי חיפוש גוגל (דורש Billing ב-AI Studio)",
      "• /status – סטטוס הקבוצה וכמות טוקנים (היום, סה״כ, הודעה אחרונה)",
      "• /mode all – אענה על כל הודעה בקבוצה",
      "• /mode mention – אענה רק כשמתייגים אותי או מגיבים להודעה שלי (ברירת מחדל)",
      "• /save <מידע> – שמירת פרט קבוע בזיכרון הקבוצה (טיסה, מלון, משימה)",
      "• /notes – הצגת כל הפרטים השמורים בקבוצה",
      "• /delnote <מספר> – מחיקת פרט שמור",
      "• /reminders – הצגת כל התזכורות המתוזמנות בקבוצה",
      "• /delreminder <מספר> – ביטול תזכורת",
      "• /jobs – הצגת משימות חוזרות/תנאיות (Cron)",
      "• /runjob <מספר> – הרצה מיידית לבדיקת משימה חוזרת",
      "• /deljob <מספר> – מחיקת משימה חוזרת",
      "• /wa – סטטוס וואטסאפ וקבוצות במעקב",
      "• /wa_groups – רשימת קבוצות הוואטסאפ לבחירה",
      "• /wa_watch <מספר> [על מי] – הוספת קבוצת וואטסאפ למעקב",
      "• /wa_summary [שעות] – סיכום דברים חשובים מהוואטסאפ מאז הפעם האחרונה",
      "• /sheet [קישור] – חיבור/הצגת קובץ Google Sheets של הקבוצה (אפשר גם לבקש ליצור חדש בצ'אט!)",
      "• /doc [קישור] – חיבור/הצגת מסמך Google Docs של הקבוצה (אפשר גם לבקש ליצור חדש בצ'אט!)",
      "• /cal [ימים | list | set <id>] – הצגת אירועים קרובים מ-Google Calendar או בחירת יומן",
      "• /home [sync | שם חדר/מכשיר] – סטטוס בית חכם (Shelly) וסנכרון שמות מ-Shelly Cloud",
      "• /tv [list | pause | play | stop | on | off] – שליטה וסטטוס טלוויזיה וסרטים (smart-media)",
      "• /reset – איפוס היסטוריית הצ'אט (בלי למחוק הערות וקבצים שמורים)",
      "• /id – הצגת מזהי המשתמש והקבוצה",
      "",
      "טיפ: אפשר לשלוח לקבוצה קבצי .txt / .md, קבצי PDF, תמונות, הודעות קוליות או לינקים! הבוט יודע גם לחפש ברשת, לקרוא לינקים ולשמור הערות בעצמו כשתבקשו.",
    ].join("\n")
  );
});

bot.command("topic", async (ctx) => {
  const topic = ctx.match?.trim();
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);

  if (!topic) {
    await ctx.reply(
      state.topic
        ? `הנושא הנוכחי של הקבוצה:\n${state.topic}`
        : "עדיין לא הוגדר נושא לקבוצה. כתבו למשל:\n/topic טיול לפראג באפריל"
    );
    return;
  }

  state.topic = topic;
  saveChatState(state);
  await ctx.reply(`עודכן נושא הקבוצה:\n${topic}`);
});

bot.command("mode", async (ctx) => {
  const modeArg = (ctx.match || "").trim().toLowerCase();
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);

  if (modeArg !== "all" && modeArg !== "mention") {
    await ctx.reply(
      `מצב נוכחי: ${state.mode}\nלשינוי כתבו:\n/mode all (עונה על הכל)\n/mode mention (עונה רק בתיוג או Reply)`
    );
    return;
  }

  state.mode = modeArg;
  saveChatState(state);
  await ctx.reply(
    modeArg === "all"
      ? "מעולה – מעכשיו אענה על כל הודעה בקבוצה הזו."
      : "מעולה – מעכשיו אקשיב ברקע ואענה רק כשמתייגים אותי או מגיבים להודעה שלי."
  );
});

bot.command("save", async (ctx) => {
  const text = ctx.match?.trim();
  if (!text) {
    await ctx.reply("כתבו מה לשמור, למשל:\n/save טיסה הלוך לפראג ב-12.4 בשעה 08:30");
    return;
  }
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  addNote(state, text, getSenderName(ctx));
  await ctx.reply(`נשמר בזיכרון הקבוע של הקבוצה (${state.notes.length} פריטים).`);
});

bot.command("notes", async (ctx) => {
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  if (state.notes.length === 0) {
    await ctx.reply("אין עדיין פרטים שמורים בקבוצה הזו. אפשר להוסיף עם /save");
    return;
  }
  const list = state.notes
    .map((n, i) => `${i + 1}. ${n.text}${n.author ? ` (${n.author})` : ""}`)
    .join("\n");
  await sendLongReply(ctx, `פרטים שמורים בקבוצה:\n\n${list}`);
});

bot.command("delnote", async (ctx) => {
  const num = Number((ctx.match || "").trim());
  if (!Number.isInteger(num) || num < 1) {
    await ctx.reply("כתבו מספר פריט למחיקה, למשל: /delnote 1");
    return;
  }
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  const removed = deleteNoteByIndex(state, num);
  if (!removed) {
    await ctx.reply("לא נמצא פריט עם המספר הזה.");
    return;
  }
  await ctx.reply(`נמחק: ${removed.text}`);
});

bot.command("reminders", async (ctx) => {
  const admin = isAdminChat(ctx.chat.id);
  const items = listChatReminders(ctx.chat.id, { allChats: admin });
  if (items.length === 0) {
    await ctx.reply(
      admin
        ? "אין כרגע תזכורות מתוזמנות באף צ'אט.\nאפשר פשוט לכתוב לי למשל: \"תזכיר לנו מחר ב-19:00 לעשות צ'ק-אין\"."
        : "אין כרגע תזכורות מתוזמנות לקבוצה הזו.\nאפשר פשוט לכתוב לי למשל: \"תזכיר לנו מחר ב-19:00 לעשות צ'ק-אין\"."
    );
    return;
  }
  const list = items
    .map((r, i) => {
      const icon = r.action ? "⚡" : "⏰";
      const chatBadge = admin && r.chatTitle ? ` *(${r.chatTitle})*` : "";
      return `${i + 1}. ${icon} ${formatLocalDateTime(r.dueAtIso)}${chatBadge} — ${r.text}`;
    })
    .join("\n");
  const title = admin ? "תזכורות פתוחות (כל הצ'אטים):" : "תזכורות פתוחות בקבוצה:";
  await sendLongReply(
    ctx,
    `${title}\n\n${list}\n\nלביטול תזכורת: /delreminder <מספר>`
  );
});

bot.command("delreminder", async (ctx) => {
  const num = Number((ctx.match || "").trim());
  if (!Number.isInteger(num) || num < 1) {
    await ctx.reply("כתבו מספר תזכורת לביטול, למשל: /delreminder 1");
    return;
  }
  const admin = isAdminChat(ctx.chat.id);
  const removed = cancelChatReminderByIndex(ctx.chat.id, num, { allChats: admin });
  if (!removed) {
    await ctx.reply("לא נמצאה תזכורת עם המספר הזה.");
    return;
  }
  await ctx.reply(
    `בוטלה התזכורת (${formatLocalDateTime(removed.dueAtIso)}): ${removed.text}`
  );
});

bot.command("jobs", async (ctx) => {
  const admin = isAdminChat(ctx.chat.id);
  const items = listChatJobs(ctx.chat.id, { allChats: admin });
  if (items.length === 0) {
    await ctx.reply(
      admin
        ? "אין כרגע משימות חוזרות/תנאיות באף צ'אט.\nאפשר לבקש בשפה טבעית, למשל:\n\"כל ערב ב-18:00 תבדוק אם צפוי גשם מחר בפרדס חנה, ורק אם כן תתריע להכניס את הכביסה\""
        : "אין כרגע משימות חוזרות/תנאיות בקבוצה הזו.\nאפשר לבקש בשפה טבעית, למשל:\n\"כל ערב ב-18:00 תבדוק אם צפוי גשם מחר בפרדס חנה, ורק אם כן תתריע להכניס את הכביסה\""
    );
    return;
  }

  const lines = items.map((j, i) => {
    const stateIcon = !j.enabled ? "⏸️" : j.expired ? "🏁" : "🟢";
    const condLabel = j.onlyNotifyIfTriggered ? "תנאי (שקט אם לא מתקיים)" : "תמיד שולח";
    const untilPart = j.stopAtLocal ? ` | עד: ${j.stopAtLocal}` : "";
    const chatBadge = admin && j.chatTitle ? ` *(${j.chatTitle})*` : "";
    const lastRun = j.lastRunAt
      ? `${formatLocalDateTime(j.lastRunAt)} (${j.lastStatus})`
      : "טרם רץ";
    return [
      `${i + 1}. ${stateIcon} **${j.name}**${chatBadge}`,
      `   • תזמון: \`${j.cron}\` | ריצה הבאה: ${j.nextRunLocal || "—"}${untilPart}`,
      `   • מצב: ${condLabel} | ריצה אחרונה: ${lastRun}`,
    ].join("\n");
  });

  const heading = admin
    ? "⚙️ **משימות מתוזמנות (כל הצ'אטים):**"
    : "⚙️ **משימות מתוזמנות בקבוצה:**";
  await sendLongReply(
    ctx,
    `${heading}\n\n${lines.join("\n\n")}\n\nלבדיקה מיידית: \`/runjob <מספר>\` | למחיקה: \`/deljob <מספר>\``
  );
});

bot.command("deljob", async (ctx) => {
  const num = Number((ctx.match || "").trim());
  if (!Number.isInteger(num) || num < 1) {
    await ctx.reply("כתבו מספר משימה למחיקה מרשימת /jobs, למשל: /deljob 1");
    return;
  }
  const admin = isAdminChat(ctx.chat.id);
  const removed = deleteChatJobByIndex(ctx.chat.id, num, { allChats: admin });
  if (!removed) {
    await ctx.reply("לא נמצאה משימה עם המספר הזה.");
    return;
  }
  await ctx.reply(`🗑️ נמחקה המשימה החוזרת: ${removed.name} (${removed.cron})`);
});

bot.command("runjob", async (ctx) => {
  const num = Number((ctx.match || "").trim());
  if (!Number.isInteger(num) || num < 1) {
    await ctx.reply("כתבו מספר משימה להרצה מיידית, למשל: /runjob 1");
    return;
  }
  const admin = isAdminChat(ctx.chat.id);
  const res = await withLiveStatus(ctx, "⏳ מריץ את המשימה המתוזמנת...", () =>
    runChatJobByIndex(ctx.chat.id, num, { allChats: admin })
  );
  if (!res) {
    await ctx.reply("לא נמצאה משימה עם המספר הזה.");
    return;
  }
  if (!res.ok) {
    await ctx.reply(`שגיאה בהרצת המשימה "${res.jobName || num}": ${res.error}`);
    return;
  }
  if (!res.notified) {
    await ctx.reply(
      `✅ המשימה "${res.jobName}" רצה בהצלחה — התנאי לא התקיים ולכן לא נשלחה התראה.`
    );
  }
});

bot.command("wa", async (ctx) => {
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  const status = await getWahaSessionStatus();
  const cfg = ensureChatWhatsAppConfig(state);
  const lastDigestStr = cfg.lastDigestTimestamp
    ? formatLocalDateTime(new Date(cfg.lastDigestTimestamp * 1000).toISOString())
    : "עדיין לא הופק סיכום (ברירת מחדל: 24 שעות אחרונות)";

  const watchedList =
    cfg.watchedGroups.length > 0
      ? cfg.watchedGroups
          .map(
            (g, i) =>
              `${i + 1}. ${g.name}${g.about ? ` (בנוגע ל: ${g.about})` : ""}`
          )
          .join("\n")
      : "(אין עדיין קבוצות במעקב בצ'אט הזה)";

  await sendLongReply(
    ctx,
    [
      `📱 סטטוס WhatsApp (קריאה בלבד): ${status.status}`,
      status.error ? `שגיאה: ${status.error}` : "",
      `🕒 סיכום אחרון בצ'אט הזה: ${lastDigestStr}`,
      "",
      "👀 קבוצות במעקב בצ'אט הזה:",
      watchedList,
      "",
      "טיפ: אפשר גם פשוט לבקש בשפה טבעית! למשל:",
      "• \"תמצא את כל הקבוצות שקשורות לכיתה ב1 או ד2 או יקינטון ותוסיף למעקב\"",
      "• \"באילו קבוצות פעילות מהשבוע האחרון הופיע השם צבר?\"",
    ]
      .filter(Boolean)
      .join("\n")
  );
});

bot.command("wa_start", async (ctx) => {
  try {
    const res = await ensureWahaSessionStarted();
    await ctx.reply(
      `חיבור WhatsApp במצב: ${res.status || "STARTED"}\nלסריקת QR היכנסו מהמחשב הביתי ל:\nhttp://10.0.1.238:3000/dashboard`
    );
  } catch (err) {
    await ctx.reply(`שגיאה בהפעלת WhatsApp: ${err.message}`);
  }
});

bot.command("wa_groups", async (ctx) => {
  try {
    const groups = await listWhatsAppGroups(ctx.chat.id);
    if (groups.length === 0) {
      await ctx.reply(
        "לא נמצאו קבוצות וואטסאפ עדיין. ודאו שהסריקה של ה-QR הושלמה (בדיקה עם /wa) והמתינו כדקה לסנכרון."
      );
      return;
    }
    const list = groups
      .slice(0, 60)
      .map((g, i) => `${i + 1}. ${g.name}`)
      .join("\n");
    await sendLongReply(
      ctx,
      `קבוצות הוואטסאפ שלך (לפי פעילות אחרונה):\n\n${list}\n\nלהוספת קבוצה למעקב כתבו למשל:\n/wa_watch 1 הגן של נועה`
    );
  } catch (err) {
    await ctx.reply(`שגיאה בטעינת קבוצות וואטסאפ: ${err.message}`);
  }
});

bot.command("wa_watch", async (ctx) => {
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  const arg = (ctx.match || "").trim();
  const match = arg.match(/^(\d+)(?:\s+([\s\S]+))?$/);
  if (!match) {
    await ctx.reply(
      "שימוש: /wa_watch <מספר מהרשימה> [על מי הקבוצה]\nלמשל: /wa_watch 3 הגן של נועה"
    );
    return;
  }
  const num = Number(match[1]);
  const about = (match[2] || "").trim();
  const group = getLastListedGroupByIndex(ctx.chat.id, num);
  if (!group) {
    await ctx.reply("לא נמצאה קבוצה במספר הזה. הריצו קודם /wa_groups.");
    return;
  }
  addWatchedGroupsToChat(state, [{ id: group.id, name: group.name, about }]);
  await ctx.reply(
    `✅ הקבוצה "${group.name}" נוספה למעקב בצ'אט הזה${about ? ` (בנוגע ל: ${about})` : ""}.`
  );
});

bot.command("wa_unwatch", async (ctx) => {
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  const num = Number((ctx.match || "").trim());
  if (!Number.isInteger(num) || num < 1) {
    await ctx.reply("שימוש: /wa_unwatch <מספר מרשימת /wa>");
    return;
  }
  const removed = removeWatchedGroupByIndex(state, num);
  if (!removed) {
    await ctx.reply("לא נמצאה קבוצה במעקב במספר הזה.");
    return;
  }
  await ctx.reply(`הוסרה מהמעקב בצ'אט הזה: ${removed.name}`);
});

bot.command("wa_summary", async (ctx) => {
  await withChatLock(ctx.chat.id, async () => {
    const isPrivate = ctx.chat.type === "private";
    const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
    const hoursArg = (ctx.match || "").trim().replace(/h$/i, "");
    const hoursOverride = hoursArg ? Number(hoursArg) : null;

    if (hoursArg && (!Number.isFinite(hoursOverride) || hoursOverride <= 0)) {
      await ctx.reply("שימוש: /wa_summary (מאז הפעם האחרונה) או /wa_summary 24 (24 שעות אחרונות)");
      return;
    }

    try {
      const payload = await withLiveStatus(
        ctx,
        "⏳ סורק הודעות חדשות מקבוצות הוואטסאפ ומכין סיכום...",
        async () => {
          const fetched = await fetchNewMessagesForWatchedGroups(state, hoursOverride);
          if (!fetched.ok || fetched.totalMessages === 0) {
            return { fetched, summary: null };
          }
          const summary = await summarizeWhatsAppMessages(state, fetched);
          return { fetched, summary };
        }
      );

      if (!payload.fetched.ok) {
        await ctx.reply(
          "עדיין לא נבחרו קבוצות וואטסאפ למעקב בצ'אט הזה.\nאפשר פשוט לבקש ממני בשפה טבעית (למשל \"תמצא את כל הקבוצות שקשורות ל... ותוסיף למעקב\") או להריץ /wa_groups."
        );
        return;
      }

      if (payload.fetched.totalMessages === 0) {
        if (!hoursOverride) {
          markDigestCheckpoint(state, payload.fetched.nowUnixSec);
        }
        await ctx.reply(
          `אין הודעות חדשות בקבוצות שבמעקב מאז ${payload.fetched.sinceLocal}.`
        );
        return;
      }

      recordUsage(state, payload.summary.model, payload.summary.usage);
      if (!hoursOverride) {
        markDigestCheckpoint(state, payload.fetched.nowUnixSec);
      }

      const fullSummaryMsg = payload.summary.text;
      appendHistory(state, "user", `/wa_summary${hoursOverride ? ` ${hoursOverride}` : ""}`, getSenderName(ctx), maxHistory);
      appendHistory(state, "model", fullSummaryMsg, "Gemini", maxHistory);

      await sendLongReply(ctx, fullSummaryMsg);
    } catch (err) {
      console.error("WhatsApp summary error:", err);
      await ctx.reply(`שגיאה בהפקת סיכום וואטסאפ: ${err.message}`);
    }
  });
});

bot.command("sheet", async (ctx) => {
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  const arg = (ctx.match || "").trim();
  const authMode = getGoogleAuthMode();
  const saEmail = getServiceAccountEmail();
  const folderPath = getProjectFolderDisplayPath();

  if (!arg) {
    const authLine =
      authMode === "oauth2"
        ? `✅ חיבור Google OAuth2 פעיל (קבצים חדשים נוצרים ב-Drive תחת ${folderPath}).`
        : authMode === "service_account"
          ? `✅ חיבור Google Service Account פעיל (שתפו קבצים כ-Editor עם: ${saEmail}).\nℹ️ ליצירת קבצים אוטומטית ב-Drive שלך יש להריץ את הגדרת OAuth2.`
          : "⚠️ Google API עדיין לא מוגדר בשרת (הריצו את סקריפט ה-OAuth2 או שימו Service Account ב-secrets/).";

    const lines = [
      state.sheetId
        ? `📊 Google Sheet פעיל בקבוצה:\nhttps://docs.google.com/spreadsheets/d/${state.sheetId}/edit`
        : "אין כרגע Google Sheet מקושר לקבוצה הזו.",
      "",
      authLine,
      "",
      "לקישור גיליון קיים: /sheet <קישור ל-Google Sheets>\nלניתוק: /sheet unlink\nאו פשוט בקשו ממני בשפה טבעית: \"תפתח לנו גיליון חדש לתקציב הטיול\"",
    ];
    await ctx.reply(lines.join("\n"));
    return;
  }

  if (arg.toLowerCase() === "unlink") {
    state.sheetId = "";
    saveChatState(state);
    await ctx.reply("הגיליון נותק מהקבוצה.");
    return;
  }

  const sheetId = extractSpreadsheetId(arg);
  if (!sheetId) {
    await ctx.reply("לא הצלחתי לזהות קישור תקין של Google Sheets.");
    return;
  }

  state.sheetId = sheetId;
  saveChatState(state);

  if (isSheetsConfigured()) {
    try {
      const info = await getSpreadsheetInfo(sheetId);
      rememberLinkedFile(state, {
        id: sheetId,
        title: info.title,
        type: "sheet",
        url: info.url,
      });
      const tabs = info.sheets.map((s) => s.title).join(", ");
      await ctx.reply(
        `✅ הגיליון "${info.title}" חובר בהצלחה!\nטאבים שנמצאו: ${tabs}`
      );
      return;
    } catch (err) {
      const hint =
        authMode === "service_account" && saEmail
          ? `\nודאו ששיתפתם את הגיליון (Editor) עם:\n${saEmail}`
          : "";
      await ctx.reply(
        `שמרתי את הקישור לגיליון, אבל עדיין אין לי הרשאה לקרוא אותו.${hint}\n\n(${err.message})`
      );
      return;
    }
  }

  await ctx.reply(
    "שמרתי את הקישור לגיליון! ברגע שיוגדר חיבור Google OAuth2 בשרת – אוכל לקרוא ולכתוב אליו."
  );
});

bot.command("doc", async (ctx) => {
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  const arg = (ctx.match || "").trim();
  const authMode = getGoogleAuthMode();
  const folderPath = getProjectFolderDisplayPath();

  if (!arg) {
    const authLine =
      authMode === "oauth2"
        ? `✅ חיבור Google OAuth2 פעיל (מסמכים חדשים נוצרים ב-Drive תחת ${folderPath}).`
        : authMode === "service_account"
          ? "⚠️ כרגע פעיל Service Account בלבד. ליצירת Google Docs בחשבון שלך יש להשלים את הגדרת OAuth2."
          : "⚠️ Google API עדיין לא מוגדר בשרת.";

    const lines = [
      state.docId
        ? `📄 Google Doc פעיל בקבוצה:\nhttps://docs.google.com/document/d/${state.docId}/edit`
        : "אין כרגע Google Doc מקושר לקבוצה הזו.",
      "",
      authLine,
      "",
      "לקישור מסמך קיים: /doc <קישור ל-Google Docs>\nלניתוק: /doc unlink\nאו פשוט בקשו ממני: \"תצור מסמך חדש עם תוכנית הטיול לפראג\"",
    ];
    await ctx.reply(lines.join("\n"));
    return;
  }

  if (arg.toLowerCase() === "unlink") {
    state.docId = "";
    saveChatState(state);
    await ctx.reply("המסמך נותק מהקבוצה.");
    return;
  }

  const docId = extractDocId(arg);
  if (!docId) {
    await ctx.reply("לא הצלחתי לזהות קישור תקין של Google Docs.");
    return;
  }

  state.docId = docId;
  saveChatState(state);

  if (isDocsConfigured()) {
    try {
      const info = await getDocumentInfo(docId);
      rememberLinkedFile(state, {
        id: docId,
        title: info.title,
        type: "doc",
        url: info.url,
      });
      await ctx.reply(`✅ המסמך "${info.title}" חובר בהצלחה!`);
      return;
    } catch (err) {
      await ctx.reply(
        `שמרתי את הקישור למסמך, אבל עדיין אין לי הרשאה לקרוא אותו.\n(${err.message})`
      );
      return;
    }
  }

  await ctx.reply(
    "שמרתי את הקישור למסמך! ברגע שיוגדר חיבור Google OAuth2 בשרת – אוכל לקרוא ולערוך אותו."
  );
});

bot.command("cal", async (ctx) => {
  if (!isCalendarConfigured()) {
    await ctx.reply("⚠️ Google Calendar לא מוגדר עדיין בשרת (יש להשלים OAuth2).");
    return;
  }

  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  const arg = (ctx.match || "").trim();

  try {
    if (arg.toLowerCase() === "list") {
      const res = await listCalendars();
      if (res.calendars.length === 0) {
        await ctx.reply("לא נמצאו יומנים בחשבון.");
        return;
      }
      const list = res.calendars
        .map(
          (c, i) =>
            `${i + 1}. **${c.summary}**${c.primary ? " *(ראשי)*" : ""}\n   ID: \`${c.id}\``
        )
        .join("\n");
      await sendLongReply(
        ctx,
        `📅 **יומנים זמינים בחשבון:**\n\n${list}\n\nלבחירת יומן לצ'אט הזה: \`/cal set <ID>\``
      );
      return;
    }

    if (arg.toLowerCase().startsWith("set ")) {
      const calId = arg.slice(4).trim();
      if (!calId) {
        await ctx.reply("שימוש: /cal set <calendar_id> (או /cal set primary)");
        return;
      }
      state.calendarId = calId === "primary" ? "" : calId;
      saveChatState(state);
      await ctx.reply(`✅ יומן ברירת המחדל בצ'אט עודכן ל: ${calId}`);
      return;
    }

    const days = arg ? Number(arg) : 7;
    if (!Number.isFinite(days) || days < 1 || days > 90) {
      await ctx.reply(
        "שימוש:\n• /cal (אירועים ב-7 הימים הקרובים)\n• /cal 14 (14 ימים קדימה)\n• /cal list (רשימת היומנים בחשבון)\n• /cal set <ID> (בחירת יומן לצ'אט)"
      );
      return;
    }

    const calId = state.calendarId || DEFAULT_CALENDAR_ID;
    const res = await listCalendarEvents({ calendarId: calId, days });
    const heading = `📅 **אירועים קרובים (${days} ימים)** · *${res.calendarSummary}*`;
    await sendLongReply(ctx, formatEventsListMarkdown(res.events, heading));
  } catch (err) {
    console.error("Calendar command error:", err);
    await ctx.reply(`שגיאה בגישה ל-Google Calendar: ${err.message}`);
  }
});

bot.command("home", async (ctx) => {
  const arg = (ctx.match || "").trim();
  try {
    if (arg.toLowerCase() === "sync") {
      const { shellyRes, tuyaRes } = await withLiveStatus(
        ctx,
        "⏳ מסנכרן התקני Shelly ו-Tuya...",
        async () => {
          const shellyRes = await discoverShellyDevices({ syncCloud: true });
          const tuyaRes = isTuyaConfigured() ? await syncTuyaDevices() : null;
          return { shellyRes, tuyaRes };
        }
      );
      const cloudNote = shellyRes.cloudSynced
        ? "✅ שמות וחדרים סונכרנו מ-Shelly Cloud."
        : shellyRes.cloudError
          ? `⚠️ סנכרון Shelly Cloud נכשל (${shellyRes.cloudError}) — נשמרו נתונים מקומיים.`
          : "ℹ️ Shelly Cloud לא מוגדר — נשמרו שמות מקומיים.";
      const list = shellyRes.devices
        .map(
          (d) =>
            `• **${d.name}**${d.room ? ` *(${d.room})*` : ""} — \`${d.ip}\` [${d.profile}${d.auth ? " 🔒" : ""}]`
        )
        .join("\n");
      const tuyaSection = tuyaRes
        ? tuyaRes.ok
          ? `\n\n📡 **Tuya סונכרן:** ${tuyaRes.remotesCount} שלטים · ${tuyaRes.scenesCount} תרחישים · ${tuyaRes.devicesCount} מכשירים`
          : `\n\n⚠️ **סנכרון Tuya נכשל:** ${tuyaRes.error}`
        : "";
      await sendLongReply(
        ctx,
        `🏠 **נמצאו ${shellyRes.foundCount} התקני Shelly** (\`${shellyRes.ipRange}\`)\n${cloudNote}\n\n${list}${tuyaSection}`
      );
      return;
    }

    const status = await withLiveStatus(
      ctx,
      "⏳ בודק סטטוס חי מהבית החכם...",
      () => getShellyLiveStatus({ query: arg })
    );
    const tuyaBlock = !arg && isTuyaConfigured()
      ? formatTuyaSummaryMarkdown(loadSavedTuyaState())
      : "";
    await sendLongReply(ctx, `${formatHomeStatusMarkdown(status)}${tuyaBlock}`);
  } catch (err) {
    console.error("Home/Shelly command error:", err);
    await ctx.reply(`שגיאה בגישה לבית החכם: ${err.message}`);
  }
});

bot.command("tv", async (ctx) => {
  const arg = (ctx.match || "").trim().toLowerCase();
  try {
    if (arg === "list" || arg === "watchlist") {
      await sendLongReply(ctx, formatWatchlistMarkdown(listWatchlist()));
      return;
    }
    if (arg === "pause" || arg === "play" || arg === "stop") {
      const res = await callSmartMediaTool("control_tv_playback", { action: arg });
      if (!res.ok) {
        await ctx.reply(`⚠️ ${res.error}`);
        return;
      }
      const labels = { pause: "⏸️ הושהה.", play: "▶️ חודש הניגון.", stop: "⏹️ הופסק הניגון ונשמר המיקום." };
      await ctx.reply(labels[arg]);
      return;
    }
    if (arg === "on" || arg === "wake") {
      const res = await callSmartMediaTool("tv_power", { action: "wake" });
      await ctx.reply(res.ok ? "📺 נשלח Wake-on-LAN להדלקת הטלוויזיה." : `⚠️ ${res.error}`);
      return;
    }
    if (arg === "off" || arg === "power_off") {
      const res = await callSmartMediaTool("tv_power", { action: "power_off" });
      await ctx.reply(res.ok ? "📺 הטלוויזיה כובתה והניגון הופסק." : `⚠️ ${res.error}`);
      return;
    }
    if (arg === "reboot") {
      const res = await callSmartMediaTool("tv_power", { action: "soft_reboot" });
      await ctx.reply(res.ok ? "🔄 בוצע Soft Reboot לטלוויזיה (איפוס Tizen/eARC)." : `⚠️ ${res.error}`);
      return;
    }

    const { status, cw } = await withLiveStatus(
      ctx,
      "⏳ בודק סטטוס טלוויזיה ו-smart-media...",
      async () => {
        const [status, cw] = await Promise.all([
          callSmartMediaTool("get_tv_status", {}),
          callSmartMediaTool("get_continue_watching", { include_caught_up: false }).catch(() => ({
            items: [],
          })),
        ]);
        return { status, cw };
      }
    );

    const wl = listWatchlist();
    await sendLongReply(
      ctx,
      formatTvStatusMarkdown(status, cw?.items || [], wl.count)
    );
  } catch (err) {
    console.error("TV/smart-media command error:", err);
    await ctx.reply(`שגיאה בגישה ל-smart-media: ${err.message}`);
  }
});

bot.command("reset", async (ctx) => {
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  state.history = [];
  saveChatState(state);
  await ctx.reply("היסטוריית הצ'אט אופסה. ההערות השמורות והקבצים של הקבוצה נשארו שמורים.");
});

bot.command("model", async (ctx) => {
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  const arg = (ctx.match || "").trim();

  if (!arg) {
    const active = getActiveModel(state);
    const presetsList = Object.entries(MODEL_PRESETS)
      .map(([key, info]) => `• /model ${key}  ←  ${info.label} (${info.id})`)
      .join("\n");
    await ctx.reply(
      [
        `המודל הפעיל כרגע בקבוצה הזו: ${active}`,
        "",
        "להחלפת מודל:",
        presetsList,
        "",
        "אפשר גם לכתוב שם מלא של כל מודל API, למשל: /model gemini-3.8-flash",
      ].join("\n")
    );
    return;
  }

  const resolved = resolveModelInput(arg);
  if (!resolved) {
    await ctx.reply(
      "שם מודל לא תקין. שלחו /model כדי לראות את הרשימה."
    );
    return;
  }

  state.model = resolved;
  saveChatState(state);
  await ctx.reply(`המודל של הקבוצה הוחלף ל: ${resolved}`);
});

function formatNum(n) {
  return Number(n || 0).toLocaleString("en-US");
}

function makeBar(current, limit) {
  if (!limit || limit <= 0) return "";
  const pct = Math.min(100, Math.round((current / limit) * 100));
  const filled = Math.round(pct / 10);
  return `[${"█".repeat(filled)}${"░".repeat(10 - filled)}] ${pct}%`;
}

bot.command("search", async (ctx) => {
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  const arg = (ctx.match || "").trim().toLowerCase();

  if (arg !== "on" && arg !== "off") {
    await ctx.reply(
      `חיפוש גוגל בקבוצה כרגע: ${state.searchEnabled ? "מופעל (on)" : "כבוי (off)"}\nלשינוי כתבו /search on או /search off\n*(שימו לב: Google Search Grounding דורש Billing פעיל ב-AI Studio).*`
    );
    return;
  }

  state.searchEnabled = arg === "on";
  saveChatState(state);
  await ctx.reply(
    state.searchEnabled
      ? "חיפוש גוגל הופעל בקבוצה הזו."
      : "חיפוש גוגל כובה בקבוצה הזו."
  );
});

bot.command("status", async (ctx) => {
  const isPrivate = ctx.chat.type === "private";
  const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
  const activeModel = getActiveModel(state);
  const today = new Date().toISOString().slice(0, 10);
  const u = state.usage || {};
  const todayReqs = u.todayDate === today ? u.todayRequests || 0 : 0;
  const todayToks = u.todayDate === today ? u.todayTokens || 0 : 0;
  const todayRateLimits = u.todayDate === today ? u.todayRateLimits || 0 : 0;
  const globalUsage = getGlobalUsage();

  const lines = [
    `📊 סטטוס: ${state.title}`,
    `• מודל פעיל: ${activeModel}`,
    `• חיבור Google Workspace: ${getGoogleAuthMode()} (${getProjectFolderDisplayPath()})`,
    `• חיפוש גוגל: ${state.searchEnabled ? "מופעל" : "כבוי"}`,
    `• מצב תגובה: ${state.mode}`,
    `• נושא: ${state.topic || "(לא הוגדר)"}`,
    `• היסטוריה פעילה: ${state.history.length} הודעות | הערות קבועות: ${state.notes.length}`,
    "",
    "🔢 שימוש בקבוצה הזו:",
    `• היום: ${formatNum(todayToks)} טוקנים (${formatNum(todayReqs)} בקשות)`,
    `• סה״כ: ${formatNum(u.totalTokens)} טוקנים (${formatNum(u.totalRequests)} בקשות)`,
  ];

  if (u.lastRequest) {
    lines.push(
      `• הודעה אחרונה (${u.lastRequest.model}): ${formatNum(u.lastRequest.totalTokens)} טוקנים (קלט ${formatNum(u.lastRequest.promptTokens)} / פלט ${formatNum(u.lastRequest.candidatesTokens)})`
    );
  }

  lines.push(
    "",
    `📈 מימוש הקצבה היומית (בכל הקבוצות – ${globalUsage.chatsCount} צ'אטים):`,
    `• בקשות היום: ${formatNum(globalUsage.todayRequests)} / ${formatNum(dailyRequestLimit)} ${makeBar(globalUsage.todayRequests, dailyRequestLimit)}`,
    `• טוקנים היום: ${formatNum(globalUsage.todayTokens)} / ${formatNum(dailyTokenLimit)} ${makeBar(globalUsage.todayTokens, dailyTokenLimit)}`,
    `• סה״כ מצטבר: ${formatNum(globalUsage.totalTokens)} טוקנים (${formatNum(globalUsage.totalRequests)} בקשות)`,
    `• חריגות קצב/מכסה (429) היום: ${todayRateLimits}`,
    "",
    "ℹ️ הערה: Google API לא מחזיר אחוז מכסה מדויק בזמן אמת – המדדים למעלה הם לפי היעד ב-.env. למכסה המדויקת של גוגל: aistudio.google.com/usage"
  );

  await ctx.reply(lines.join("\n"));
});

function shouldRespondToMessage(ctx, state, rawText) {
  if (ctx.chat.type === "private") return true;
  if (state.mode === "all") return true;

  const botUsername = ctx.me?.username?.toLowerCase();
  const isMentioned =
    botUsername && rawText.toLowerCase().includes(`@${botUsername}`);
  const isReplyToBot =
    ctx.message?.reply_to_message?.from?.id === ctx.me?.id;

  return Boolean(isMentioned || isReplyToBot);
}

bot.on("message", async (ctx) => {
  const msg = ctx.message;
  if (!msg) return;

  await withChatLock(ctx.chat.id, async () => {
    const isPrivate = ctx.chat.type === "private";
    const state = loadChatState(ctx.chat.id, getChatTitle(ctx), isPrivate);
    const sender = getSenderName(ctx);
    const rawText = msg.text || msg.caption || "";

    // Handle uploaded text/markdown knowledge files directly
    if (msg.document && /\.(txt|md|csv|json)$/i.test(msg.document.file_name || "")) {
      try {
        const buf = await downloadTelegramFile(ctx, msg.document.file_id);
        const content = buf.toString("utf8");
        saveKnowledgeFile(ctx.chat.id, msg.document.file_name, content);
        await ctx.reply(
          `שמרתי את הקובץ "${msg.document.file_name}" בזיכרון הקבוע של הקבוצה! אקרא מתוכו אוטומטית כשתשאלו משהו קשור.`
        );
        if (!rawText) return;
      } catch (err) {
        console.error("Failed to save knowledge file:", err);
        await ctx.reply("הייתה שגיאה בשמירת הקובץ. נסו שוב.");
        return;
      }
    }

    const respond = shouldRespondToMessage(ctx, state, rawText);

    // If not responding in group, still save plain text to rolling context
    if (!respond) {
      if (rawText) {
        appendHistory(state, "user", rawText, sender, maxHistory);
      }
      return;
    }

    // Strip @botUsername mention from prompt for cleaner input
    const botUsername = ctx.me?.username;
    const cleanedText = botUsername
      ? rawText.replace(new RegExp(`@${botUsername}`, "gi"), "").trim()
      : rawText.trim();

    const attachments = [];

    try {
      await ctx.replyWithChatAction("typing");

      if (msg.photo && msg.photo.length > 0) {
        const bestPhoto = msg.photo[msg.photo.length - 1];
        const buf = await downloadTelegramFile(ctx, bestPhoto.file_id);
        attachments.push({
          mimeType: "image/jpeg",
          base64Data: buf.toString("base64"),
        });
      } else if (msg.document && msg.document.mime_type) {
        const supported =
          msg.document.mime_type === "application/pdf" ||
          msg.document.mime_type.startsWith("image/") ||
          msg.document.mime_type.startsWith("audio/");
        if (supported) {
          const buf = await downloadTelegramFile(ctx, msg.document.file_id);
          attachments.push({
            mimeType: msg.document.mime_type,
            base64Data: buf.toString("base64"),
          });
        }
      } else if (msg.voice) {
        const buf = await downloadTelegramFile(ctx, msg.voice.file_id);
        attachments.push({
          mimeType: msg.voice.mime_type || "audio/ogg",
          base64Data: buf.toString("base64"),
        });
      } else if (msg.audio) {
        const buf = await downloadTelegramFile(ctx, msg.audio.file_id);
        attachments.push({
          mimeType: msg.audio.mime_type || "audio/mpeg",
          base64Data: buf.toString("base64"),
        });
      }

      const promptForModel = cleanedText
        ? `[${sender}]: ${cleanedText}`
        : `[${sender}] sent an attachment. Please analyze it, summarize key details relevant to our group/trip, and respond helpfully.`;

      const result = await withLiveStatus(ctx, "⏳ חושב...", () =>
        askGemini(state, promptForModel, attachments, sender)
      );

      // Save turn to rolling history & record token usage
      const historyUserText =
        cleanedText || (attachments.length > 0 ? "[שלח/ה קובץ או הודעה קולית]" : "");
      appendHistory(state, "user", historyUserText, sender, maxHistory);
      appendHistory(state, "model", result.text, "Gemini", maxHistory);
      recordUsage(state, result.model, result.usage);

      const replyExtra = {};
      const spotifyKb = buildSpotifyInlineKeyboard(result.uiHints?.spotifyChoice);
      if (spotifyKb) {
        replyExtra.reply_markup = spotifyKb;
      }
      await sendLongReply(ctx, result.text, replyExtra);
    } catch (err) {
      console.error("Error handling message:", err);
      const errText = String(err?.message || "");
      if (err?.status === 429 || /429|RESOURCE_EXHAUSTED|quota/i.test(errText)) {
        recordRateLimit(state);
        await ctx.reply(
          "הגענו כרגע למגבלת הקצב/הקצבה של המודל (429). אפשר להמתין דקה או להחליף מודל עם /model lite"
        );
        return;
      }
      if (
        err?.name === "AbortError" ||
        err?.name === "TimeoutError" ||
        /fetch failed|Headers Timeout|UND_ERR_HEADERS_TIMEOUT|timed out/i.test(errText)
      ) {
        await ctx.reply(
          "⏱️ שרתי Gemini לא הגיבו בזמן (עומס זמני). העברתי את המודל האיטי להשהיה קצרה — נסו לשלוח שוב עכשיו!"
        );
        return;
      }
      await ctx.reply(
        `אופס, קרתה שגיאה מול Gemini:\n${errText || "שגיאה לא ידועה"}`
      );
    }
  });
});

bot.on("callback_query:data", async (ctx) => {
  const userId = String(ctx.from?.id || "");
  if (allowedUserIds.size > 0 && !allowedUserIds.has(userId)) {
    await ctx.answerCallbackQuery({ text: "אין הרשאה.", show_alert: true });
    return;
  }

  const data = String(ctx.callbackQuery?.data || "");
  const match = data.match(/^sp:([pq]):([A-Za-z0-9]{10,32})$/);
  if (!match) {
    await ctx.answerCallbackQuery();
    return;
  }

  const [, mode, trackId] = match;
  const trackUri = `spotify:track:${trackId}`;
  const sender = getSenderName(ctx);

  try {
    if (mode === "p") {
      await ctx.answerCallbackQuery({ text: "🎵 מפעיל בטלוויזיה..." });
      const res = await playSpotifyOnTv({
        spotifyUri: trackUri,
        confirmIfAmbiguous: false,
      });
      if (!res.ok) {
        await sendLongReply(ctx, `⚠️ לא הצלחתי לנגן: ${res.error}`);
        return;
      }
      const trackLabel = res.playing?.artists
        ? `**${res.playing.name}** — ${res.playing.artists}`
        : `**${res.playing?.name || trackUri}**`;
      const accPart = res.account?.displayName ? ` (${res.account.displayName})` : "";
      await sendLongReply(
        ctx,
        `▶️ ${sender} בחר/ה: ${trackLabel}\n📺 מנגן עכשיו ב-**${res.device?.name || "הטלוויזיה"}**${accPart}`
      );
    } else {
      await ctx.answerCallbackQuery({ text: "➕ מוסיף לתור..." });
      const res = await controlSpotifyPlayback({
        action: "queue",
        spotifyUri: trackUri,
        confirmIfAmbiguous: false,
      });
      if (!res.ok) {
        await sendLongReply(ctx, `⚠️ לא הצלחתי להוסיף לתור: ${res.error}`);
        return;
      }
      const trackLabel = res.queued?.artists
        ? `**${res.queued.name}** — ${res.queued.artists}`
        : `**${res.queued?.name || trackUri}**`;
      await sendLongReply(
        ctx,
        `➕ ${sender} הוסיף/ה לתור: ${trackLabel} (${res.device || "Spotify"})`
      );
    }
  } catch (err) {
    console.error("[Spotify callback] Error:", err);
    await sendLongReply(ctx, `⚠️ שגיאה ב-Spotify: ${err?.message || "שגיאה לא ידועה"}`);
  }
});

bot.catch((err) => {
  console.error("Bot error:", err);
});

const shutdown = () => {
  console.log("Shutting down assistant-bot...");
  stopJobsLoop();
  bot.stop();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

async function executeScheduledReminderAction(action) {
  if (!action || !action.type) {
    return { ok: false, error: "Invalid scheduled action payload." };
  }
  if (action.type === "shelly_control") {
    return await controlShellyDevice(action.params || {});
  }
  if (action.type === "tuya_run_scene") {
    const p = action.params || {};
    return await triggerTuyaScene(String(p.sceneQuery || ""), {
      times: p.times ? Number(p.times) : 1,
    });
  }
  return { ok: false, error: `Unknown scheduled action type: ${action.type}` };
}

console.log("Starting assistant-bot...");
startReminderLoop(bot, executeScheduledReminderAction);
startJobsLoop(bot, runScheduledAgentJob);
bot.start({
  onStart: (botInfo) => {
    console.log(`Bot @${botInfo.username} is running!`);
  },
});
