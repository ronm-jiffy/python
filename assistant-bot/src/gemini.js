import { GoogleGenAI } from "@google/genai";
import { listKnowledgeFiles } from "./storage.js";
import { getNowLocalDescription } from "./reminders.js";
import { DEFAULT_LOCATION } from "./weather.js";
import { getProjectFolderDisplayPath } from "./googleDrive.js";
import { NO_ALERT_SENTINEL } from "./jobs.js";
import { loadSavedShellyDevices } from "./shelly.js";
import { loadSavedTuyaState } from "./tuya.js";
import { WHATSAPP_SUMMARY_FORMAT_GUIDE } from "./whatsapp.js";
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
    "Formatting: use standard Markdown (**bold**, *italic*, `code`, bullet lists, `>` for quote cards, `>>` for collapsible expandable quote blocks, and [descriptive links](https://...)). Do not emit raw HTML tags; the bot converts Markdown (including tables) into clean mobile-friendly Telegram HTML automatically.",
    "Multiple family members may participate in the same chat. User messages are prefixed with [Name]: so you know who is speaking.",
    "You have live tools: web_search, fetch_url, get_weather, read_knowledge_file, save_note, delete_note, schedule_reminder, list_reminders, cancel_reminder, recurring conditional Cron jobs (schedule_job, list_jobs, toggle_job, delete_job, run_job_now), WhatsApp tools (whatsapp_list_all_groups, whatsapp_watch_groups, whatsapp_unwatch_groups, whatsapp_search_all_active_groups, whatsapp_digest, whatsapp_read_group), Google Drive/Sheets tools (drive_list_files, sheet_create, sheet_get_info, sheet_read, sheet_append_rows, sheet_update_range, sheet_add_tab), Google Docs tools (doc_create, doc_read, doc_append, doc_replace_text), Google Calendar tools (calendar_list_calendars, calendar_list_events, calendar_create_event, calendar_update_event, calendar_delete_event), local Shelly smart-home tools (shelly_discover, shelly_list_devices, shelly_get_status, shelly_control, shelly_rename_device), and Tuya smart-home tools (tuya_sync, tuya_list, tuya_run_scene, tuya_ir_send, tuya_device_command).",
    "Smart-home guidance: for Shelly lights, shutters (תריסים), LED strips, or boiler (דוד), and for Tuya IR/RF remotes & Tap-to-Run scenes (fireplace/קמין, pergola/פרגולה, outdoor fan/מאוורר), match the user's request semantically across Hebrew/English AND forgive typos using the Smart Home Directories below, passing exact IPs / scene IDs / remote IDs. Use allow_multiple=true ONLY when the user explicitly asks to control a whole room or all devices. Format smart-home statuses nicely by room using quote cards (`>`), 🟡 for ON, ⚫ for OFF, 🔘 for pulse relay, and a visual bar (`█████ פתוח` / `██░░░ 30%` / `░░░░░ סגור`) for shutters.",
    "Scheduling guidance: use schedule_reminder for simple one-time text reminders; use schedule_job for recurring schedules or conditional checks (e.g. 'every evening at 18:00 check if it will rain tomorrow in Pardes Hanna and alert only if yes').",
    `Default weather location (when the user does not specify a city): ${DEFAULT_LOCATION}. Always use get_weather (not web_search) for weather questions.`,
    `New Google Sheets and Docs are automatically created inside Google Drive folder: ${getProjectFolderDisplayPath()} and linked to this chat.`,
    "Each Telegram chat has its OWN separate WhatsApp watch-list. When the user asks to find or watch groups matching topics/classes (e.g. 'all groups related to B1, D2, or Yakinton'), call whatsapp_list_all_groups, match flexibly (ignoring punctuation/quotes/emojis), and either list them or call whatsapp_watch_groups if asked to watch them. When the user asks to find all active groups mentioning a person/keyword (e.g. 'Tzabar'), call whatsapp_search_all_active_groups.",
    `Current local date & time: ${getNowLocalDescription()}`,
    `Chat title: ${chatState.title || "Shared Chat"}`,
    `Active Google Sheet ID: ${chatState.sheetId || "(none linked yet)"}`,
    `Active Google Doc ID: ${chatState.docId || "(none linked yet)"}`,
    `Active Google Calendar ID: ${chatState.calendarId || "primary"}`,
  ];

  if (Array.isArray(chatState.linkedFiles) && chatState.linkedFiles.length > 0) {
    lines.push("\n=== Linked Google Workspace Files for This Chat ===");
    for (const f of chatState.linkedFiles.slice(0, 10)) {
      lines.push(`• [${f.type}] ${f.title} (id: ${f.id})`);
    }
  }

  const shellyDevices = loadSavedShellyDevices();
  if (shellyDevices.length > 0) {
    lines.push("\n=== Smart Home Devices (Shelly LAN Directory) ===");
    for (const d of shellyDevices) {
      const roomPart = d.room ? ` (${d.room})` : "";
      const chNames = (d.channels || [])
        .map((c) => c.name)
        .filter((n) => n && n !== d.name);
      const chPart = chNames.length > 0 ? ` | channels: ${chNames.join(", ")}` : "";
      const pulsePart = d.channels?.some((c) => c.isPulse) ? " [pulse]" : "";
      lines.push(`• ${d.name}${roomPart} — ip: ${d.ip} [${d.profile}]${pulsePart}${chPart}`);
    }
  }

  const tuyaState = loadSavedTuyaState();
  if (tuyaState.scenes.length > 0 || tuyaState.remotes.length > 0 || tuyaState.devices.length > 0) {
    lines.push("\n=== Smart Home Remotes & Scenes (Tuya Directory) ===");
    for (const s of tuyaState.scenes) {
      lines.push(`• [scene] ${s.name} (scene_id: ${s.sceneId})`);
    }
    for (const r of tuyaState.remotes) {
      const keys = r.keys.map((k) => k.keyName || k.key).filter(Boolean).join(", ");
      lines.push(`• [remote] ${r.name} (remote_id: ${r.remoteId}) | keys: ${keys || "(none)"}`);
    }
  }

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

  const knowledgeFiles = listKnowledgeFiles(chatState.chatId);
  if (knowledgeFiles.length > 0) {
    lines.push(
      "\n=== Uploaded Knowledge Files for This Group (On-Demand) ===",
      "These files are stored permanently for this chat. Call read_knowledge_file when the user's question may relate to them:"
    );
    for (const f of knowledgeFiles) {
      const previewPart = f.preview ? ` — "${f.preview}"` : "";
      lines.push(`• ${f.name} (${f.sizeChars.toLocaleString("en-US")} chars)${previewPart}`);
    }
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

async function callModel(
  ai,
  modelId,
  contents,
  systemInstruction,
  useGoogleSearch,
  toolDeclarations = TOOL_DECLARATIONS
) {
  const config = { systemInstruction };
  if (useGoogleSearch) {
    config.tools = [{ googleSearch: {} }];
  } else {
    config.tools = [{ functionDeclarations: toolDeclarations }];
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

const JOB_EXCLUDED_TOOLS = new Set([
  "schedule_job",
  "toggle_job",
  "delete_job",
  "run_job_now",
]);

/**
 * Lean background runner for recurring/conditional Cron jobs.
 * Runs WITHOUT the 40-message chat history to save tokens and keep evaluations
 * focused on live tool outputs (weather, calendar, WhatsApp, web, Docs/Sheets).
 */
export async function runScheduledAgentJob(chatState, job) {
  const ai = getClient();
  const activeModel = getActiveModel(chatState);
  const candidates = getCandidateModels(activeModel);
  const jobTools = TOOL_DECLARATIONS.filter((t) => !JOB_EXCLUDED_TOOLS.has(t.name));

  const systemLines = [
    "You are executing an automated recurring background job for a family Telegram chat.",
    "Respond in Hebrew unless the job instructions ask otherwise. Use clean Markdown (bold, bullets, links; no raw HTML).",
    `Current local date & time: ${getNowLocalDescription()}`,
    `Default weather location: ${DEFAULT_LOCATION}`,
    `Chat title: ${chatState.title || "Shared Chat"}`,
    `Active Google Sheet ID: ${chatState.sheetId || "(none)"}`,
    `Active Google Doc ID: ${chatState.docId || "(none)"}`,
    `Active Google Calendar ID: ${chatState.calendarId || "primary"}`,
  ];

  if (chatState.topic) {
    systemLines.push(`Group topic: ${chatState.topic}`);
  }

  if (job.onlyNotifyIfTriggered) {
    systemLines.push(
      "",
      "CRITICAL CONDITIONAL ALERT PROTOCOL:",
      "1. First gather fresh live facts using your tools (e.g. get_weather, calendar_list_events, whatsapp_digest, web_search).",
      `2. Evaluate the condition strictly. If the condition is NOT met (nothing to alert about), reply with ONLY the exact token ${NO_ALERT_SENTINEL} and NOTHING else.`,
      `3. If the condition IS met, write a short, practical, actionable alert message in Hebrew (do NOT include ${NO_ALERT_SENTINEL}).`
    );
  } else {
    systemLines.push(
      "",
      "Execute the scheduled task using your live tools and return a concise, practical Hebrew update to send to the chat."
    );
  }

  const systemInstruction = systemLines.join("\n");
  const contents = [
    {
      role: "user",
      parts: [
        {
          text: `Scheduled Job Name: ${job.name}\nInstructions: ${job.prompt}`,
        },
      ],
    },
  ];

  let modelIdx = 0;
  let usedModel = candidates[modelIdx];
  let totalUsage = { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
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
          false,
          jobTools
        );
        break;
      } catch (err) {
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

    const modelContent = response?.candidates?.[0]?.content;
    if (modelContent) {
      contents.push(modelContent);
    }

    const responseParts = [];
    for (const call of calls) {
      const result = await executeToolCall(call, chatState, "Scheduler");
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

  return {
    text: response?.text?.trim() || "",
    model: usedModel,
    usage: totalUsage,
  };
}

export async function summarizeWhatsAppMessages(chatState, digestPayload) {
  const ai = getClient();
  const activeModel = getActiveModel(chatState);

  const systemInstruction = [
    "אתה עוזר משפחתי חכם שמסכם הודעות חדשות מקבוצות וואטסאפ (גן, בית ספר, חוגים, משפחה).",
    `תאריך ושעה נוכחיים: ${getNowLocalDescription()}`,
    "המטרה שלך: לסנן רעש מיותר (תודה, אימוג'ים, מדבקות, בדיחות סתמיות) ולהחזיר סיכום מועיל, נקי ומסודר לפי הכללים הבאים:",
    "",
    WHATSAPP_SUMMARY_FORMAT_GUIDE,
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

  const userPrompt = [
    `סטטיסטיקה: מאז ${digestPayload.sinceLocal} | ${digestPayload.activeGroupsCount} קבוצות פעילות | ${digestPayload.quietGroupsCount} קבוצות שקטות | ${digestPayload.totalMessages} הודעות סה״כ.`,
    "",
    "להלן ההודעות החדשות מהקבוצות במעקב:",
    "",
    blocks.join("\n\n"),
  ].join("\n");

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
