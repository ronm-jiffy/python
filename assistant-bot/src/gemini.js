import { GoogleGenAI } from "@google/genai";
import { loadKnowledgeText } from "./storage.js";
import { getNowLocalDescription } from "./reminders.js";
import { executeToolCall, TOOL_DECLARATIONS } from "./tools.js";

const apiKey = process.env.GEMINI_API_KEY;
export const DEFAULT_MODEL = process.env.GEMINI_MODEL || "gemini-helium";
export const FALLBACK_MODELS = [
  process.env.GEMINI_FALLBACK_MODEL || "gemini-3.6-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
];

function getCandidateModels(primaryModel) {
  return [...new Set([primaryModel, ...FALLBACK_MODELS].filter(Boolean))];
}

function isRetryableModelError(err) {
  return (
    err?.status === 503 ||
    err?.status === 429 ||
    /503|429|UNAVAILABLE|high demand|RESOURCE_EXHAUSTED|quota/i.test(
      String(err?.message || "")
    )
  );
}

export const MODEL_PRESETS = {
  helium: { id: "gemini-helium", label: "Gemini Helium (דור 4, יעיל ליום-יום)" },
  flash: { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash (חדש ומהיר)" },
  flash36: { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash (יציב במיוחד ב-Free Tier)" },
  lite: { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite (קל ומהיר)" },
  neon: { id: "gemini-4-neon", label: "Gemini 4 Neon (דגל מהיר וחזק)" },
  carbon: { id: "gemini-4-carbon", label: "Gemini 4 Carbon (חשיבה מורכבת)" },
  pro: { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro (פרו)" },
};

export function resolveModelInput(input) {
  const clean = (input || "").trim().toLowerCase();
  if (!clean) return null;
  if (MODEL_PRESETS[clean]) {
    return MODEL_PRESETS[clean].id;
  }
  if (/^[a-z0-9][a-z0-9._-]{2,64}$/i.test(clean)) {
    return clean;
  }
  return null;
}

export function getActiveModel(chatState) {
  return chatState?.model || DEFAULT_MODEL;
}

let aiClient = null;

function getClient() {
  if (!aiClient) {
    if (!apiKey) {
      throw new Error("Missing GEMINI_API_KEY in .env");
    }
    aiClient = new GoogleGenAI({ apiKey });
  }
  return aiClient;
}

function buildSystemInstruction(chatState) {
  const lines = [
    "You are a helpful, friendly, and organized personal & family AI assistant in a Telegram chat.",
    "Respond in the same language the user writes in (usually Hebrew). Be concise, practical, and easy to read on mobile.",
    "Multiple family members may participate in the same chat. User messages are prefixed with [Name]: so you know who is speaking.",
    "You have live tools: web_search, fetch_url, save_note, delete_note, schedule_reminder, list_reminders, cancel_reminder, WhatsApp tools (whatsapp_list_all_groups, whatsapp_watch_groups, whatsapp_unwatch_groups, whatsapp_search_all_active_groups, whatsapp_digest, whatsapp_read_group), and Google Sheets tools (sheet_get_info, sheet_read, sheet_append_rows, sheet_update_range, sheet_add_tab).",
    "Each Telegram chat has its OWN separate WhatsApp watch-list. When the user asks to find or watch groups matching topics/classes (e.g. 'all groups related to B1, D2, or Yakinton'), call whatsapp_list_all_groups, match flexibly (ignoring punctuation/quotes/emojis), and either list them or call whatsapp_watch_groups if asked to watch them. When the user asks to find all active groups mentioning a person/keyword (e.g. 'Tzabar'), call whatsapp_search_all_active_groups.",
    `Current local date & time: ${getNowLocalDescription()}`,
    `Chat title: ${chatState.title || "Shared Chat"}`,
    `Linked Google Sheet ID: ${chatState.sheetId || "(none linked yet)"}`,
  ];

  if (chatState.topic) {
    lines.push(`Group topic / focus: ${chatState.topic}`);
  }

  if (chatState.notes && chatState.notes.length > 0) {
    lines.push("\n=== Pinned Group Notes (Permanent Memory) ===");
    chatState.notes.forEach((n, idx) => {
      const who = n.author ? ` (${n.author})` : "";
      lines.push(`${idx + 1}. ${n.text}${who}`);
    });
  }

  const knowledgeText = loadKnowledgeText(chatState.chatId);
  if (knowledgeText) {
    lines.push(
      "\n=== Uploaded Knowledge & Past Chat Exports for This Group ===",
      knowledgeText
    );
  }

  return lines.join("\n");
}

function buildContents(chatState, currentUserText, attachments = []) {
  const contents = [];

  for (const msg of chatState.history) {
    const formatted =
      msg.role === "user" && msg.author
        ? `[${msg.author}]: ${msg.text}`
        : msg.text;

    contents.push({
      role: msg.role === "model" ? "model" : "user",
      parts: [{ text: formatted }],
    });
  }

  const currentParts = [];
  if (currentUserText && currentUserText.trim()) {
    currentParts.push({ text: currentUserText.trim() });
  }

  for (const att of attachments) {
    currentParts.push({
      inlineData: {
        mimeType: att.mimeType,
        data: att.base64Data,
      },
    });
  }

  if (currentParts.length > 0) {
    contents.push({
      role: "user",
      parts: currentParts,
    });
  }

  return contents;
}

async function callModel(ai, modelId, contents, systemInstruction, useGoogleSearch) {
  const config = { systemInstruction };
  if (useGoogleSearch) {
    config.tools = [{ googleSearch: {} }];
  } else {
    config.tools = [{ functionDeclarations: TOOL_DECLARATIONS }];
  }
  return ai.models.generateContent({
    model: modelId,
    contents,
    config,
  });
}

function mergeUsage(acc, usage) {
  if (!usage) return acc;
  return {
    promptTokenCount: (acc.promptTokenCount || 0) + Number(usage.promptTokenCount || 0),
    candidatesTokenCount:
      (acc.candidatesTokenCount || 0) + Number(usage.candidatesTokenCount || 0),
    totalTokenCount: (acc.totalTokenCount || 0) + Number(usage.totalTokenCount || 0),
  };
}

export async function askGemini(
  chatState,
  currentUserText,
  attachments = [],
  senderName = ""
) {
  const ai = getClient();
  const activeModel = getActiveModel(chatState);
  let useGoogleSearch = Boolean(chatState?.searchEnabled);
  const systemInstruction = buildSystemInstruction(chatState);
  const contents = buildContents(chatState, currentUserText, attachments);

  const candidates = getCandidateModels(activeModel);
  let modelIdx = 0;
  let usedModel = candidates[modelIdx];
  let totalUsage = { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
  const toolsUsed = [];

  const MAX_TOOL_ROUNDS = 5;
  let response = null;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    while (true) {
      try {
        response = await callModel(
          ai,
          usedModel,
          contents,
          systemInstruction,
          useGoogleSearch
        );
        break;
      } catch (err) {
        const isQuotaWithSearch = useGoogleSearch && err?.status === 429;
        if (isQuotaWithSearch) {
          useGoogleSearch = false;
          continue;
        }
        if (isRetryableModelError(err) && modelIdx + 1 < candidates.length) {
          modelIdx += 1;
          usedModel = candidates[modelIdx];
          continue;
        }
        throw err;
      }
    }

    totalUsage = mergeUsage(totalUsage, response?.usageMetadata);

    const calls = response?.functionCalls;
    if (!calls || calls.length === 0) {
      break;
    }

    // Append model's tool-call turn
    const modelContent = response?.candidates?.[0]?.content;
    if (modelContent) {
      contents.push(modelContent);
    }

    // Execute all requested tool calls and send responses back
    const responseParts = [];
    for (const call of calls) {
      toolsUsed.push(call.name);
      const result = await executeToolCall(call, chatState, senderName);
      responseParts.push({
        functionResponse: {
          name: call.name,
          response: { result },
        },
      });
    }

    contents.push({
      role: "user",
      parts: responseParts,
    });
  }

  const text =
    response?.text?.trim() || "לא הצלחתי להפיק תשובה הפעם. נסו לשאול שוב.";

  return {
    text,
    model: usedModel,
    usage: totalUsage,
    toolsUsed,
  };
}

export async function summarizeWhatsAppMessages(chatState, digestPayload) {
  const ai = getClient();
  const activeModel = getActiveModel(chatState);

  const systemInstruction = [
    "אתה עוזר משפחתי חכם שמסכם הודעות חדשות מקבוצות וואטסאפ (גן, בית ספר, חוגים, משפחה).",
    `תאריך ושעה נוכחיים: ${getNowLocalDescription()}`,
    "המטרה שלך: לסנן רעש מיותר (תודה, אימוג'ים, מדבקות, בדיחות סתמיות) ולהחזיר סיכום מועיל ומסודר בשני חלקים:",
    "",
    "חלק 1 – ✅ דברים שצריך לזכור / לעשות (משימות, אירועים, בקשות, שינויים):",
    "כולל: להביא חולצה לבנה/ציוד/אוכל/פירות לגן או לבי״ס, ארוחת ערב משפחתית, מפגשים, שינוי שעה של חוג/איסוף, תשלום, מסיבה, טיול, טופס, הודעות ממורה/גננת/מאמן, או כל תוכנית עתידית.",
    "פורמט חובה לכל פריט בחלק 1:",
    "• 📌 קבוצה: <שם הקבוצה>",
    "  👤 בנוגע למי: <למי זה קשור – לפי תיאור הקבוצה ותוכן ההודעה>",
    "  📝 מה צריך לזכור: <פירוט מדויק כולל תאריך/שעה אם צוין, ותמצית ההודעה>",
    "(אם באמת אין אף משימה או אירוע בחלק 1, כתוב: 'אין כרגע משימות או אירועים מיוחדים.')",
    "",
    "חלק 2 – 💬 על מה דיברו בקצרה (עדכון כללי):",
    "לכל קבוצה שהיו בה הודעות – שורה אחת קצרה שמסכמת על מה הייתה השיחה בגדול, כדי שההורים ירגישו שלא פספסו שום דבר חשוב.",
  ].join("\n");

  const blocks = digestPayload.groups.map((g) => {
    const header = `=== קבוצה: ${g.groupName}${g.about ? ` (בנוגע ל: ${g.about})` : ""} ===`;
    if (g.error) {
      return `${header}\n[שגיאה בקריאת הקבוצה: ${g.error}]`;
    }
    if (!g.messages || g.messages.length === 0) {
      return `${header}\n(אין הודעות חדשות)`;
    }
    const msgs = g.messages
      .map((m) => `[${m.time}] ${m.sender}: ${m.text}`)
      .join("\n");
    return `${header}\n${msgs}`;
  });

  const userPrompt = `להלן ההודעות החדשות מהקבוצות במעקב החל מ-${digestPayload.sinceLocal}:\n\n${blocks.join("\n\n")}`;

  const candidates = getCandidateModels(activeModel);
  let usedModel = candidates[0];
  let response = null;
  let lastErr = null;

  for (const candidate of candidates) {
    usedModel = candidate;
    try {
      response = await ai.models.generateContent({
        model: usedModel,
        contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        config: { systemInstruction },
      });
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (!isRetryableModelError(err)) {
        throw err;
      }
    }
  }
  if (lastErr) throw lastErr;

  return {
    text: response?.text?.trim() || "לא הצלחתי להפיק סיכום.",
    model: usedModel,
    usage: response?.usageMetadata || null,
  };
}
