import fs from "node:fs";
import path from "node:path";
import { TIMEZONE } from "./reminders.js";
import { saveChatState } from "./storage.js";

const DATA_DIR = path.resolve("data");
const LEGACY_WA_CONFIG_FILE = path.join(DATA_DIR, "whatsapp-config.json");
const WAHA_URL = (process.env.WAHA_URL || "http://waha:3000").replace(/\/+$/, "");
const WAHA_API_KEY = process.env.WAHA_API_KEY || "";
const SESSION_NAME = "default";

/**
 * Shared Option-2 mobile formatting guide (grouped by child/person + collapsible
 * background block via `>>` -> `<blockquote expandable>`) used by both `/wa_summary`
 * and natural-language `whatsapp_digest` calls so output is always consistent.
 */
export const WHATSAPP_SUMMARY_FORMAT_GUIDE = [
  "פורמט חובה לסיכום וואטסאפ (קיבוץ לפי ילד/קטגוריה, קצר וקריא במובייל):",
  "",
  "1. שורת כותרת אחת בראש ההודעה:",
  "📋 **סיכום וואטסאפ** · מאז <sinceLocal> (`<activeGroupsCount> פעילות` · `<quietGroupsCount> שקטות`)",
  "",
  "2. חלק ראשון — **🚨 דחוף / משימות לזכור** (מקובץ לפי ילד/אדם לפי תיאור הקבוצה ותוכן ההודעה, או 'כללי' אם לא משויך לילד):",
  "כלול רק דברים שבאמת צריך לזכור או לפעול לגביהם: ציוד/חולצה/אוכל לגן או לבי״ס, איסוף מוקדם, שינוי שעה/ביטול שיעור או חוג, אירוע/מסיבה/טיול עתידי, תשלום, טופס, הודעה ממורה/גננת/מאמן.",
  "הצג כל משימה ככרטיס ציטוט (`>` בתחילת כל שורה, עם שורה ריקה בין כרטיסים):",
  "> 👤 **<שם הילד/הקטגוריה>** · *<שם הקבוצה>* — **<מתי / דחיפות>**",
  "> <תמצית מדויקת וברורה של מה צריך לזכור או לעשות>",
  "(אם באמת אין אף משימה או אירוע עתידי לזכור, כתוב בשורה אחת: ✅ אין כרגע משימות או אירועים מיוחדים לזכור.)",
  "",
  "3. קו מפריד (`---`) ואחריו חלק שני — **💬 רקע לפי ילדים** *(לחצו לפתיחה)*:",
  "עבור קבוצות שהיו בהן הודעות אך ללא משימות חדשות (סמול טוק / אירועים שכבר עברו), סכם בתוך בלוק מתקפל באמצעות `>> ` בתחילת כל שורה (חובה `>> `!), מקובץ לשורה אחת קצרה לכל ילד/קטגוריה (אחד כמה קבוצות של אותו ילד לשורה אחת):",
  ">> • **<שם הילד>** · *<שמות הקבוצות>* — <תמצית קצרה וממוקדת בשורה אחת>",
  "(אל תפרט את הקבוצות השקטות שלא היו בהן הודעות — המספר שלהן כבר בכותרת. אם לא היו קבוצות רקע בכלל, דלג על הקו המפריד ועל חלק 2.)",
].join("\n");

// Per-chat cache of last listed groups so /wa_watch <number> works smoothly
const lastListedByChat = new Map();

function loadLegacyConfigOnce() {
  if (!fs.existsSync(LEGACY_WA_CONFIG_FILE)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(LEGACY_WA_CONFIG_FILE, "utf8"));
    return {
      watchedGroups: Array.isArray(parsed.watchedGroups) ? parsed.watchedGroups : [],
      lastDigestTimestamp: Number(parsed.lastDigestTimestamp || 0),
    };
  } catch {
    return null;
  }
}

export function ensureChatWhatsAppConfig(chatState) {
  if (!Array.isArray(chatState.waWatchedGroups)) {
    const legacy = loadLegacyConfigOnce();
    if (legacy && legacy.watchedGroups.length > 0) {
      chatState.waWatchedGroups = legacy.watchedGroups.map((g) => ({ ...g }));
      chatState.waLastDigestTimestamp = legacy.lastDigestTimestamp || 0;
    } else {
      chatState.waWatchedGroups = [];
      chatState.waLastDigestTimestamp = Number(chatState.waLastDigestTimestamp || 0);
    }
    saveChatState(chatState);
  }
  return {
    watchedGroups: chatState.waWatchedGroups,
    lastDigestTimestamp: Number(chatState.waLastDigestTimestamp || 0),
  };
}

async function wahaRequest(endpoint, options = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(WAHA_API_KEY ? { "X-Api-Key": WAHA_API_KEY } : {}),
    ...(options.headers || {}),
  };

  const res = await fetch(`${WAHA_URL}${endpoint}`, {
    ...options,
    headers,
    signal: AbortSignal.timeout(15000),
  });

  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!res.ok) {
    const msg =
      (typeof data === "object" && data?.message) ||
      (typeof data === "string" && data.slice(0, 150)) ||
      `HTTP ${res.status}`;
    throw new Error(`WAHA error (${res.status}): ${msg}`);
  }
  return data;
}

export async function getWahaSessionStatus() {
  try {
    const sessions = await wahaRequest("/api/sessions?all=true");
    if (Array.isArray(sessions)) {
      const found = sessions.find((s) => s.name === SESSION_NAME);
      if (found) return found;
    }
    return { name: SESSION_NAME, status: "NOT_STARTED" };
  } catch (err) {
    return { name: SESSION_NAME, status: "UNREACHABLE", error: err.message };
  }
}

export async function ensureWahaSessionStarted() {
  const current = await getWahaSessionStatus();
  if (current.status === "WORKING" || current.status === "SCAN_QR_CODE") {
    return current;
  }

  return wahaRequest("/api/sessions/start", {
    method: "POST",
    body: JSON.stringify({
      name: SESSION_NAME,
      config: {
        noweb: {
          store: {
            enabled: true,
            fullSync: false,
          },
        },
      },
    }),
  });
}

function formatTsLocal(unixSec) {
  if (!unixSec) return "";
  const d = new Date(unixSec * 1000);
  return new Intl.DateTimeFormat("he-IL", {
    timeZone: TIMEZONE,
    dateStyle: "short",
    timeStyle: "short",
  }).format(d);
}

export async function listWhatsAppGroups(chatId = null) {
  const chats = await wahaRequest(`/api/${SESSION_NAME}/chats?limit=300`);
  if (!Array.isArray(chats)) return [];

  const groups = chats
    .filter((c) => {
      const id = String(c.id || c._serialized || "");
      return id.endsWith("@g.us");
    })
    .map((c) => {
      const id = String(c.id || c._serialized || "");
      const name = String(c.name || c.subject || id).trim();
      const lastTs = Number(c.timestamp || c.conversationTimestamp || 0);
      return { id, name, lastTs, lastActiveLocal: formatTsLocal(lastTs) };
    })
    .sort((a, b) => b.lastTs - a.lastTs);

  if (chatId !== null) {
    lastListedByChat.set(String(chatId), groups);
  }
  return groups;
}

export function getLastListedGroupByIndex(chatId, oneBasedIndex) {
  const list = lastListedByChat.get(String(chatId)) || [];
  const idx = oneBasedIndex - 1;
  if (idx < 0 || idx >= list.length) return null;
  return list[idx];
}

export function addWatchedGroupsToChat(chatState, groupsToAdd) {
  ensureChatWhatsAppConfig(chatState);
  const added = [];

  for (const item of groupsToAdd) {
    const id = String(item.id || "").trim();
    const name = String(item.name || id).trim();
    const about = String(item.about || "").trim();
    if (!id) continue;

    const existing = chatState.waWatchedGroups.find((g) => g.id === id);
    if (existing) {
      existing.name = name;
      if (about) existing.about = about;
    } else {
      chatState.waWatchedGroups.push({ id, name, about });
    }
    added.push({ id, name, about });
  }

  saveChatState(chatState);
  return added;
}

export function removeWatchedGroupByIndex(chatState, oneBasedIndex) {
  ensureChatWhatsAppConfig(chatState);
  const idx = oneBasedIndex - 1;
  if (idx < 0 || idx >= chatState.waWatchedGroups.length) return null;
  const [removed] = chatState.waWatchedGroups.splice(idx, 1);
  saveChatState(chatState);
  return removed;
}

export function removeWatchedGroupsByIds(chatState, ids) {
  ensureChatWhatsAppConfig(chatState);
  const idSet = new Set(ids.map((x) => String(x)));
  const before = chatState.waWatchedGroups.length;
  chatState.waWatchedGroups = chatState.waWatchedGroups.filter(
    (g) => !idSet.has(g.id)
  );
  saveChatState(chatState);
  return before - chatState.waWatchedGroups.length;
}

export function markDigestCheckpoint(chatState, unixSec) {
  ensureChatWhatsAppConfig(chatState);
  chatState.waLastDigestTimestamp = unixSec;
  saveChatState(chatState);
}

export async function fetchNewMessagesForWatchedGroups(chatState, hoursOverride = null) {
  const cfg = ensureChatWhatsAppConfig(chatState);
  if (cfg.watchedGroups.length === 0) {
    return {
      ok: false,
      reason: "NO_WATCHED_GROUPS",
      groups: [],
      sinceUnixSec: 0,
      nowUnixSec: Math.floor(Date.now() / 1000),
    };
  }

  const nowUnixSec = Math.floor(Date.now() / 1000);
  let sinceUnixSec;
  if (hoursOverride && Number(hoursOverride) > 0) {
    sinceUnixSec = nowUnixSec - Math.round(Number(hoursOverride) * 3600);
  } else if (cfg.lastDigestTimestamp > 0) {
    sinceUnixSec = cfg.lastDigestTimestamp;
  } else {
    sinceUnixSec = nowUnixSec - 24 * 3600;
  }

  const results = [];
  let totalMessages = 0;

  for (const group of cfg.watchedGroups) {
    try {
      const raw = await wahaRequest(
        `/api/${SESSION_NAME}/chats/${encodeURIComponent(group.id)}/messages?limit=150&downloadMedia=false`
      );
      const list = Array.isArray(raw) ? raw : [];

      const filtered = list
        .map((m) => {
          const ts = Number(m.timestamp || 0);
          const body = String(m.body || m.caption || "").trim();
          const sender =
            m._data?.notifyName || m.participant || m.from || "חבר קבוצה";
          return { ts, body, sender };
        })
        .filter((m) => m.ts > sinceUnixSec && m.body.length > 0)
        .sort((a, b) => a.ts - b.ts);

      totalMessages += filtered.length;
      results.push({
        groupId: group.id,
        groupName: group.name,
        about: group.about || "",
        messages: filtered.map((m) => ({
          time: formatTsLocal(m.ts),
          sender: m.sender,
          text: m.body,
        })),
      });
    } catch (err) {
      results.push({
        groupId: group.id,
        groupName: group.name,
        about: group.about || "",
        error: err.message,
        messages: [],
      });
    }
  }

  const activeGroupsCount = results.filter(
    (g) => g.messages && g.messages.length > 0
  ).length;
  const quietGroupsCount = results.length - activeGroupsCount;

  return {
    ok: true,
    sinceUnixSec,
    sinceLocal: formatTsLocal(sinceUnixSec),
    nowUnixSec,
    nowLocal: formatTsLocal(nowUnixSec),
    totalWatchedGroups: results.length,
    activeGroupsCount,
    quietGroupsCount,
    totalMessages,
    groups: results,
  };
}

export async function searchWatchedWhatsAppMessages(
  chatState,
  { groupQuery = "", keyword = "", hoursBack = 168 } = {}
) {
  const cfg = ensureChatWhatsAppConfig(chatState);
  if (cfg.watchedGroups.length === 0) {
    return {
      ok: false,
      error: "No WhatsApp groups are currently watched in this chat.",
    };
  }

  const cleanGroup = String(groupQuery || "").trim().toLowerCase();
  const cleanKeyword = String(keyword || "").trim().toLowerCase();
  const hours = Math.min(720, Math.max(1, Number(hoursBack || 168)));
  const sinceUnixSec = Math.floor(Date.now() / 1000) - Math.round(hours * 3600);

  let targetGroups = cfg.watchedGroups;
  if (cleanGroup) {
    const matched = cfg.watchedGroups.filter(
      (g) =>
        g.name.toLowerCase().includes(cleanGroup) ||
        (g.about || "").toLowerCase().includes(cleanGroup)
    );
    if (matched.length > 0) {
      targetGroups = matched;
    }
  }

  const results = [];

  for (const group of targetGroups) {
    try {
      const raw = await wahaRequest(
        `/api/${SESSION_NAME}/chats/${encodeURIComponent(group.id)}/messages?limit=200&downloadMedia=false`
      );
      const list = Array.isArray(raw) ? raw : [];

      const chrono = list
        .map((m) => ({
          ts: Number(m.timestamp || 0),
          body: String(m.body || m.caption || "").trim(),
          sender:
            m._data?.notifyName || m.participant || m.from || "חבר קבוצה",
        }))
        .filter((m) => m.ts >= sinceUnixSec && m.body.length > 0)
        .sort((a, b) => a.ts - b.ts);

      let selected = chrono;
      if (cleanKeyword) {
        const keepIndices = new Set();
        chrono.forEach((m, idx) => {
          if (
            m.body.toLowerCase().includes(cleanKeyword) ||
            m.sender.toLowerCase().includes(cleanKeyword)
          ) {
            for (
              let k = Math.max(0, idx - 2);
              k <= Math.min(chrono.length - 1, idx + 3);
              k++
            ) {
              keepIndices.add(k);
            }
          }
        });
        selected = [...keepIndices]
          .sort((a, b) => a - b)
          .map((i) => chrono[i]);
      } else if (selected.length > 80) {
        selected = selected.slice(-80);
      }

      results.push({
        groupName: group.name,
        about: group.about || "",
        totalScanned: chrono.length,
        messages: selected.map((m) => ({
          time: formatTsLocal(m.ts),
          sender: m.sender,
          text: m.body,
        })),
      });
    } catch (err) {
      results.push({
        groupName: group.name,
        about: group.about || "",
        error: err.message,
        messages: [],
      });
    }
  }

  return {
    ok: true,
    hoursBack: hours,
    groups: results,
  };
}

export async function searchAllActiveGroupsByKeyword(keyword, daysBack = 7) {
  const cleanKeyword = String(keyword || "").trim().toLowerCase();
  if (!cleanKeyword) {
    return { ok: false, error: "Please provide a non-empty keyword or person name." };
  }

  const days = Math.min(30, Math.max(1, Number(daysBack || 7)));
  const sinceUnixSec = Math.floor(Date.now() / 1000) - Math.round(days * 86400);

  const allGroups = await listWhatsAppGroups();
  const activeGroups = allGroups
    .filter((g) => g.lastTs === 0 || g.lastTs >= sinceUnixSec)
    .slice(0, 45);

  const matches = [];
  const BATCH_SIZE = 5;

  for (let i = 0; i < activeGroups.length; i += BATCH_SIZE) {
    const batch = activeGroups.slice(i, i + BATCH_SIZE);
    const batchResults = await Promise.all(
      batch.map(async (group) => {
        try {
          const raw = await wahaRequest(
            `/api/${SESSION_NAME}/chats/${encodeURIComponent(group.id)}/messages?limit=100&downloadMedia=false`
          );
          const list = Array.isArray(raw) ? raw : [];
          const hits = list
            .map((m) => ({
              ts: Number(m.timestamp || 0),
              body: String(m.body || m.caption || "").trim(),
              sender:
                m._data?.notifyName || m.participant || m.from || "חבר קבוצה",
            }))
            .filter(
              (m) =>
                m.ts >= sinceUnixSec &&
                (m.body.toLowerCase().includes(cleanKeyword) ||
                  m.sender.toLowerCase().includes(cleanKeyword) ||
                  group.name.toLowerCase().includes(cleanKeyword))
            )
            .sort((a, b) => b.ts - a.ts);

          if (hits.length === 0) return null;
          return {
            groupId: group.id,
            groupName: group.name,
            lastActiveLocal: group.lastActiveLocal,
            matchCount: hits.length,
            samples: hits.slice(0, 3).map((h) => ({
              time: formatTsLocal(h.ts),
              sender: h.sender,
              text: h.body.slice(0, 200),
            })),
          };
        } catch {
          return null;
        }
      })
    );

    for (const r of batchResults) {
      if (r) matches.push(r);
    }
  }

  return {
    ok: true,
    keyword,
    daysBack: days,
    groupsScanned: activeGroups.length,
    matchingGroups: matches,
  };
}

