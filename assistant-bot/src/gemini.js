import { GoogleGenAI } from "@google/genai";
import { isAdminChat, listKnowledgeFiles } from "./storage.js";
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
  process.env.GEMINI_FALLBACK_MODEL || "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-3.6-flash",
];

const REQUEST_TIMEOUT_MS = Math.max(
  8000,
  Number(process.env.GEMINI_REQUEST_TIMEOUT_MS || 25000)
);
const MAX_CONTEXT_MESSAGES = Math.max(
  6,
  Number(process.env.MAX_CONTEXT_MESSAGES || 16)
);
const MAX_HISTORY_ENTRY_CHARS = 1600;

const COOLDOWN_429_MS = 10 * 60 * 1000; // 10 minutes on quota exhausted
const COOLDOWN_TRANSIENT_MS = 3 * 60 * 1000; // 3 minutes on 503 / timeout / fetch failure

// In-memory circuit breaker: modelId -> { until: epochMs, reason: string }
const modelCooldowns = new Map();

export function markModelCooldown(modelId, reason, durationMs) {
  if (!modelId) return;
  modelCooldowns.set(modelId, {
    until: Date.now() + durationMs,
    reason,
  });
}

export function clearModelCooldown(modelId) {
  modelCooldowns.delete(modelId);
}

export function resetAllModelCooldowns() {
  modelCooldowns.clear();
}

export function isModelOnCooldown(modelId, now = Date.now()) {
  const entry = modelCooldowns.get(modelId);
  if (!entry) return false;
  if (now >= entry.until) {
    modelCooldowns.delete(modelId);
    return false;
  }
  return true;
}

export function getCandidateModels(primaryModel, now = Date.now()) {
  const ordered = [...new Set([primaryModel, ...FALLBACK_MODELS].filter(Boolean))];
  const healthy = ordered.filter((m) => !isModelOnCooldown(m, now));
  const cooled = ordered.filter((m) => isModelOnCooldown(m, now));
  // Always try healthy models first; keep cooled models at the tail as last resort
  return [...healthy, ...cooled];
}

export function isRetryableModelError(err) {
  const status = err?.status;
  if (status === 429 || status === 503 || status === 500 || status === 502 || status === 504) {
    return true;
  }
  const name = String(err?.name || "");
  if (name === "AbortError" || name === "TimeoutError") {
    return true;
  }
  const causeCode = String(err?.cause?.code || err?.code || "");
  if (
    /UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CONNECT_TIMEOUT|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(
      causeCode
    )
  ) {
    return true;
  }
  const msg = String(err?.message || "");
  return /503|429|UNAVAILABLE|high demand|RESOURCE_EXHAUSTED|quota|fetch failed|timed out|aborted|Headers Timeout/i.test(
    msg
  );
}

function getCooldownDurationForError(err) {
  const status = err?.status;
  const msg = String(err?.message || "");
  if (status === 429 || /429|RESOURCE_EXHAUSTED|quota/i.test(msg)) {
    return { durationMs: COOLDOWN_429_MS, reason: "429 quota" };
  }
  return {
    durationMs: COOLDOWN_TRANSIENT_MS,
    reason: status ? `HTTP ${status}` : err?.name || "timeout/fetch",
  };
}

export const MODEL_PRESETS = {
  helium: { id: "gemini-helium", label: "Gemini Helium (דור 4, יעיל ליום-יום)" },
  lite: { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite (מהיר ויציב)" },
  flash: { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash (חדש ומהיר)" },
  flash36: { id: "gemini-3.6-flash", label: "Gemini 3.6 Flash" },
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

// Categorized tool routing so every simple turn sends only ~10-16 relevant tools
// instead of all 46 tool schemas (cuts prompt tokens by ~70% and speeds up responses!)
const CORE_TOOL_NAMES = new Set([
  "web_search",
  "fetch_url",
  "get_weather",
  "save_note",
  "delete_note",
  "schedule_reminder",
  "list_reminders",
  "cancel_reminder",
]);

const DOMAIN_TOOL_PREFIXES = {
  smart_home: ["shelly_", "tuya_", "schedule_smart_home_action"],
  media: ["media_"],
  spotify: ["spotify_"],
  whatsapp: ["whatsapp_"],
  google_files: ["drive_", "sheet_", "doc_"],
  calendar: ["calendar_"],
  jobs: ["schedule_job", "list_jobs", "toggle_job", "delete_job", "run_job_now"],
};

const DOMAIN_PATTERNS = {
  smart_home:
    /תדליק|תכבה|הדלק|כבה|אור|אורות|מנור|תאור|לד|תריס|תריסים|דוד|קמין|פרגול|מאוורר|חדר|סלון|מטבח|מרפסת|גינה|משרד|בית חכם|שלי|טויה|חרגול|עגול|shelly|tuya|light|blind|shutter|cover|boiler|fireplace|pergola|fan|porch|living|kitchen|upstairs|bedroom|10\.0\.0\./i,
  media:
    /סרט|סרטים|סדרה|סדרות|פרק|עונה|לצפות|צפייה|לנגן|תנגן|נגן|שים לי|שים לנו|טלוויזיה|טלויזיה|טלוויז|סמסונג|כתוביות|תרגום|סנכרון|סטרמיו|המלצות|המשך צפייה|רשימת צפייה|פאוז|עצור|דלג|הרץ|הורד|הורדה|הורדות|ספריי|מקומי|כונן|דיסק|שטח פנוי|סאונד|סאונדבר|רמקול|איפוס|אין שמע|השמע|\btv\b|movie|series|episode|season|watch|watchlist|\bplay\b|pause|resume|seek|subtitle|stremio|smart.?media|imdb|netflix|torrent|download|library|local|earc|\barc\b|hdmi|soundbar|audio/i,
  spotify:
    /ספוטיפיי|ספוטיפי|שיר|שירים|מוזיקה|מוסיקה|פלייליסט|אלבום|זמר|להקה|מנגן|תנגן|לנגן|נגן|שים לי|שים לנו|תשים|שיר הבא|השיר הבא|שיר קודם|העבר שיר|תעביר שיר|לתור|בתור|תור ההשמעה|אחרי זה|ווליום|עוצמ|מילים|שרים|ששרים|פזמון|הולך ככה|spotify|song|music|track|playlist|album|artist|shuffle|queue|volume|lyrics?/i,
  whatsapp:
    /וואטסאפ|ווטסאפ|וואטס|קבוצ|סיכום|כיתה|כיתת|גן |בגן|לגן|הורים|מורה|גננת|חוג|בי״ס|בית ספר|צבר|יעל|עופרי|יקינטון|רבין|אמירים|whatsapp|wa_|digest/i,
  google_files:
    /גיליון|גליון|טבלה|טבלא|אקסל|שיט|מסמך|דוק|דוקס|דרייב|קובץ|קבצים|רשימ|תקציב|sheet|doc|drive|spreadsheet|document|tab/i,
  calendar:
    /יומן|לו״ז|לוז|פגיש|אירוע|תור |לתור|מסיב|השבוע|מחר |היום |חודש|calendar|event|schedule|meeting/i,
  jobs:
    /כל יום|כל ערב|כל בוקר|כל שבוע|חוזר|אוטומט|תזמון|תזמן|לתזמן|מתוזמנ|מתוזמן|משימ|התרא|כביסה|cron|job|recurring|scheduled/i,
};

/**
 * Picks only the relevant tool declarations for the current user message
 * (plus the last 2 history turns so follow-ups keep their domain tools).
 */
export function selectToolsForContext(currentUserText, chatState) {
  const recentHistoryText = (chatState?.history || [])
    .slice(-2)
    .map((m) => m.text || "")
    .join(" ");
  const combined = `${currentUserText || ""} ${recentHistoryText}`;

  const activeDomains = new Set();
  for (const [domain, regex] of Object.entries(DOMAIN_PATTERNS)) {
    if (regex.test(combined)) {
      activeDomains.add(domain);
    }
  }

  // Also check if current message mentions any saved Shelly/Tuya device name directly
  if (!activeDomains.has("smart_home")) {
    const lowerMsg = String(currentUserText || "").toLowerCase();
    const shelly = loadSavedShellyDevices();
    const tuya = loadSavedTuyaState();
    const matchesKnownDevice =
      shelly.some(
        (d) =>
          (d.name && lowerMsg.includes(d.name.toLowerCase())) ||
          (d.room && lowerMsg.includes(d.room.toLowerCase()))
      ) ||
      tuya.scenes.some((s) => s.name && lowerMsg.includes(s.name.toLowerCase()));
    if (matchesKnownDevice) {
      activeDomains.add("smart_home");
    }
  }

  const knowledgeFiles = listKnowledgeFiles(chatState?.chatId || "");
  const includeKnowledgeTool = knowledgeFiles.length > 0;

  // If no domain matched, still allow read-only calendar/files/smart_home discovery
  // only when relevant; keep core tools lean for fast general Q&A
  const selected = TOOL_DECLARATIONS.filter((tool) => {
    if (CORE_TOOL_NAMES.has(tool.name)) return true;
    if (tool.name === "read_knowledge_file") return includeKnowledgeTool;

    for (const domain of activeDomains) {
      const prefixes = DOMAIN_TOOL_PREFIXES[domain] || [];
      if (prefixes.some((p) => tool.name === p || tool.name.startsWith(p))) {
        return true;
      }
    }
    return false;
  });

  return {
    tools: selected,
    activeDomains,
    knowledgeFiles,
  };
}

function buildSystemInstruction(chatState, { activeDomains, knowledgeFiles }) {
  const includeSmartHome = activeDomains.has("smart_home");
  const includeMedia = activeDomains.has("media");
  const includeSpotify = activeDomains.has("spotify");
  const includeGoogleFiles = activeDomains.has("google_files");
  const includeCalendar = activeDomains.has("calendar");
  const includeWhatsApp = activeDomains.has("whatsapp");
  const includeJobs = activeDomains.has("jobs");

  const lines = [
    "You are a helpful, friendly, and organized personal & family AI assistant in a Telegram chat.",
    "Respond in the same language the user writes in (usually Hebrew). Be concise, practical, and easy to read on mobile.",
    "Formatting: use standard Markdown (**bold**, *italic*, `code`, bullet lists, `>` for quote cards, `>>` for collapsible expandable quote blocks, and [descriptive links](https://...)). Do not emit raw HTML tags; the bot converts Markdown (including tables) into clean mobile-friendly Telegram HTML automatically.",
    "Multiple family members may participate in the same chat. User messages are prefixed with [Name]: so you know who is speaking.",
    `Default weather location (when no city is specified): ${DEFAULT_LOCATION}. Always use get_weather (not web_search) for weather questions.`,
    `Current local date & time: ${getNowLocalDescription()}`,
    `Chat title: ${chatState.title || "Shared Chat"}`,
  ];

  if (includeJobs) {
    lines.push(
      "Scheduling guidance: use schedule_reminder for one-time text reminders; use schedule_job for recurring schedules or conditional checks. When the user asks to list scheduled actions, tasks, or reminders (e.g. 'פעולות מתוזמנות' / 'מה מתוזמן'), ALWAYS call BOTH list_reminders AND list_jobs so neither one-time nor recurring schedules are missed."
    );
  }
  if (isAdminChat(chatState.chatId)) {
    lines.push(
      "Admin chat privileges: this chat is an Admin chat. list_jobs and list_reminders return items from ALL groups and chats (each item includes chatTitle). Always mention the group/chat name (chatTitle) next to each scheduled task or reminder when displaying them."
    );
  }

  if (includeGoogleFiles) {
    lines.push(
      `New Google Sheets and Docs are automatically created inside Google Drive folder: ${getProjectFolderDisplayPath()} and linked to this chat.`,
      `Active Google Sheet ID: ${chatState.sheetId || "(none linked yet)"}`,
      `Active Google Doc ID: ${chatState.docId || "(none linked yet)"}`
    );
    if (Array.isArray(chatState.linkedFiles) && chatState.linkedFiles.length > 0) {
      lines.push("\n=== Linked Google Workspace Files for This Chat ===");
      for (const f of chatState.linkedFiles.slice(0, 10)) {
        lines.push(`• [${f.type}] ${f.title} (id: ${f.id})`);
      }
    }
  }

  if (includeCalendar) {
    lines.push(`Active Google Calendar ID: ${chatState.calendarId || "primary"}`);
  }

  if (includeMedia) {
    lines.push(
      "TV & Media guidance (smart-media on NUC -> Samsung QE65Q80T 4K TV): use `media_play` directly to search & cast a movie or TV episode in one step (auto Wake-on-LAN, 4K HDR, Hebrew subtitles, smart resume; for series without season/episode it auto-picks Continue Watching). Use `media_search`, `media_series_episodes`, `media_continue_watching`, `media_recommendations`, `media_control` (play/pause/stop/seek), `media_subtitles` (heb/eng/none/offset/auto_sync), `media_tv_power` (wake/power_off/soft_reboot), and `media_watchlist_add` / `media_watchlist_list` / `media_watchlist_remove` to save & manage movies/series for later.",
      "Pre-downloads, local library & eARC: use `media_download` to pre-download a movie/episode to the NUC (skips if already local), `media_downloads_status` to check active/recent downloads and free disk space, `media_download_cancel` to cancel/clear a job by job_id, `media_local_library` to list locally verified Q80T files, and `media_earc_diagnose` for HDMI-eARC audio diagnosis/reset (default to `dry_run=true` for checks; only set `soft_reset=true` / `dry_run=false` when the user explicitly asks to reset/fix eARC on the TV)."
    );
  }

  if (includeSpotify) {
    lines.push(
      "Spotify on TV guidance: whenever the user asks to play a song, music, artist, album, or playlist on the TV (or on Spotify, e.g. 'תנגן לי את השיר X בטלוויזיה' / 'שים מוזיקה בטלוויזיה'), call `spotify_play_on_tv` directly — it wakes the TV, launches Spotify, and uses Spotify's native Autoplay for subsequent songs! Do NOT use `media_play` for songs/music (that is only for movies & TV series). Whenever the user asks to add a song to the queue / play a song next ('תוסיף לתור את X' / 'תנגן את השיר הבא X' / 'שים אחרי זה את X'), call `spotify_control` with `action='queue'` and `query='X'`. Use `spotify_control` for pause/play/next/previous/volume/shuffle/queue, and `spotify_status` to see what is currently playing.",
      "Lyrics & ambiguous song search: 1) If the user describes a song by LYRICS or a remembered line/phrase (e.g. 'תשים את השיר ששרים בו ...' / 'יש שיר שהולך ...'), identify the exact song title + artist; if you are not 100% certain (especially Israeli or newer songs), call `web_search` with the lyric quote + 'מילים' (or 'lyrics') FIRST to find the exact song & artist! Then if 1 song is clearly the match, call `spotify_play_on_tv` (or `spotify_control` queue); if 2–4 songs could match the lyrics, call `spotify_search` with `queries: ['Song1 Artist1', 'Song2 Artist2', ...]` so Telegram shows clickable selection buttons. 2) Whenever `spotify_play_on_tv`, `spotify_control`, or `spotify_search` returns `needsChoice: true` with `options`, list the options briefly (numbered, song — artist) and tell the user to tap one of the buttons below (Telegram automatically attaches the clickable buttons!)."
    );
  }

  if (includeWhatsApp) {
    lines.push(
      "Each Telegram chat has its OWN separate WhatsApp watch-list. When asked to find/watch groups, call whatsapp_list_all_groups and match flexibly; for keyword searches across all active groups, call whatsapp_search_all_active_groups."
    );
  }

  if (includeSmartHome) {
    lines.push(
      "Smart-home guidance: match Shelly devices (lights, shutters/תריסים, LED, boiler/דוד) and Tuya scenes (fireplace/קמין, pergola/פרגולה, outdoor fan/מאוורר) semantically across Hebrew/English AND forgive typos (e.g. 'האור החרגול' -> 'Circular light') using the directories below, passing exact IPs or scene_ids. Use allow_multiple=true ONLY when asked to control a whole room or all devices.",
      "CRITICAL BOILER, FIREPLACE & TIMER RULES (GLOBAL FOR ALL CHATS): 1) The Boiler (דוד, ip 10.0.0.109) is a momentary pushbutton relay ([pulse]) connected to a contactor: BOTH turning the boiler ON and turning the boiler OFF use the EXACT SAME pulse command (action='pulse'). Because there is no status sensor on the boiler, never claim to know whether it is currently on or off. 2) To turn ON the fireplace (קמין), ALWAYS use `tuya_fireplace_ignite` (default: 2 presses, 45 seconds apart; if user says 'תדליק את הקמין 3 פעמים', pass attempts=3!). 3) Whenever the user asks to turn ON the boiler or any light/device FOR a duration (e.g. 'תדליק את הדוד ל-40 דקות' / 'תדליק את האור ל-20 דקות'), call shelly_control with `duration_minutes` (e.g. duration_minutes=40) — this fires immediately AND automatically schedules the persistent turn-off action (a second pulse for the boiler, or 'off' for regular lights) at now + duration_minutes! For 'תדליק את הקמין ל-45 דקות', pass `auto_off_minutes=45` to `tuya_fireplace_ignite`. For delayed future smart-home actions ('תכבה את הדוד עוד 30 דקות', 'תסגור את התריסים ב-22:00'), call `schedule_smart_home_action` (do NOT just set a text-only schedule_reminder!).",
      "Formatting smart-home statuses: display neatly by room with `>` quote cards, 🟡 ON, ⚫ OFF, 🔘 pulse, and `🪟 █████ פתוח` / `██░░░ 30%` / `░░░░░ סגור` for shutters."
    );

    const shellyDevices = loadSavedShellyDevices();
    if (shellyDevices.length > 0) {
      lines.push("\n=== Smart Home Devices (Shelly LAN Directory) ===");
      for (const d of shellyDevices) {
        const roomPart = d.room ? ` (${d.room})` : "";
        const chNames = (d.channels || [])
          .map((c) => c.name)
          .filter((n) => n && n !== d.name);
        const chPart = chNames.length > 0 ? ` | ch: ${chNames.join(", ")}` : "";
        const pulsePart = d.channels?.some((c) => c.isPulse) ? " [pulse]" : "";
        lines.push(`• ${d.name}${roomPart} — ip: ${d.ip} [${d.profile}]${pulsePart}${chPart}`);
      }
    }

    const tuyaState = loadSavedTuyaState();
    if (tuyaState.scenes.length > 0 || tuyaState.remotes.length > 0) {
      lines.push("\n=== Smart Home Remotes & Scenes (Tuya Directory) ===");
      for (const s of tuyaState.scenes) {
        lines.push(`• [scene] ${s.name} (scene_id: ${s.sceneId})`);
      }
      for (const r of tuyaState.remotes) {
        const keys = r.keys.map((k) => k.keyName || k.key).filter(Boolean).join(", ");
        lines.push(`• [remote] ${r.name} (remote_id: ${r.remoteId}) | keys: ${keys || "(none)"}`);
      }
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

  if (knowledgeFiles.length > 0) {
    lines.push(
      "\n=== Uploaded Knowledge Files for This Group (On-Demand) ===",
      "Call read_knowledge_file when the user's question relates to these files:"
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
  const recent = (chatState.history || []).slice(-MAX_CONTEXT_MESSAGES);

  for (const msg of recent) {
    let body = String(msg.text || "");
    if (body.length > MAX_HISTORY_ENTRY_CHARS) {
      body = `${body.slice(0, MAX_HISTORY_ENTRY_CHARS)}\n...[trimmed]`;
    }
    const formatted =
      msg.role === "user" && msg.author ? `[${msg.author}]: ${body}` : body;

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
  const config = {
    systemInstruction,
    abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  };
  if (useGoogleSearch) {
    config.tools = [{ googleSearch: {} }];
  } else if (toolDeclarations && toolDeclarations.length > 0) {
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
  const startedAt = Date.now();
  const ai = getClient();
  const activeModel = getActiveModel(chatState);
  let useGoogleSearch = Boolean(chatState?.searchEnabled);

  const selection = selectToolsForContext(currentUserText, chatState);
  const systemInstruction = buildSystemInstruction(chatState, selection);
  const contents = buildContents(chatState, currentUserText, attachments);

  const candidates = getCandidateModels(activeModel);
  let modelIdx = 0;
  let usedModel = candidates[modelIdx];
  let totalUsage = { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
  const toolsUsed = [];
  const uiHints = {};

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
          useGoogleSearch,
          selection.tools
        );
        clearModelCooldown(usedModel);
        break;
      } catch (err) {
        const isQuotaWithSearch = useGoogleSearch && err?.status === 429;
        if (isQuotaWithSearch) {
          useGoogleSearch = false;
          continue;
        }
        if (isRetryableModelError(err)) {
          const { durationMs, reason } = getCooldownDurationForError(err);
          markModelCooldown(usedModel, reason, durationMs);
          console.warn(
            `[Gemini] ${usedModel} failed (${reason}), cooling down ${Math.round(
              durationMs / 1000
            )}s`
          );
          if (modelIdx + 1 < candidates.length) {
            modelIdx += 1;
            usedModel = candidates[modelIdx];
            continue;
          }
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
      toolsUsed.push(call.name);
      const result = await executeToolCall(call, chatState, senderName);
      if (
        (call.name === "spotify_play_on_tv" ||
          call.name === "spotify_control" ||
          call.name === "spotify_search") &&
        result?.ok
      ) {
        if (result.needsChoice && Array.isArray(result.options) && result.options.length > 0) {
          uiHints.spotifyChoice = {
            mode: result.action === "queue" ? "queue" : "play",
            isAlternative: false,
            options: result.options.slice(0, 5),
          };
        } else if (Array.isArray(result.alternatives) && result.alternatives.length > 0) {
          uiHints.spotifyChoice = {
            mode: result.action === "queue" ? "queue" : "play",
            isAlternative: true,
            options: result.alternatives.slice(0, 2),
          };
        }
      }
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

  console.log(
    `[Gemini] model=${usedModel} ms=${Date.now() - startedAt} promptTok=${
      totalUsage.promptTokenCount
    } outTok=${totalUsage.candidatesTokenCount} tools=${selection.tools.length} called=${
      toolsUsed.join(",") || "none"
    }`
  );

  const text =
    response?.text?.trim() || "לא הצלחתי להפיק תשובה הפעם. נסו לשאול שוב.";

  return {
    text,
    model: usedModel,
    usage: totalUsage,
    toolsUsed,
    uiHints,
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
 * Runs WITHOUT the chat history to save tokens and uses dynamic tool routing.
 */
export async function runScheduledAgentJob(chatState, job) {
  const ai = getClient();
  const activeModel = getActiveModel(chatState);
  const candidates = getCandidateModels(activeModel);
  const selection = selectToolsForContext(`${job.name} ${job.prompt}`, {
    ...chatState,
    history: [],
  });
  const jobTools = selection.tools.filter((t) => !JOB_EXCLUDED_TOOLS.has(t.name));

  const systemLines = [
    "You are executing an automated recurring background job for a family Telegram chat.",
    "Respond in Hebrew unless the job instructions ask otherwise. Use clean Markdown (bold, bullets, links; no raw HTML).",
    `Current local date & time: ${getNowLocalDescription()}`,
    `Default weather location: ${DEFAULT_LOCATION}`,
    `Chat title: ${chatState.title || "Shared Chat"}`,
    `Active Google Calendar ID: ${chatState.calendarId || "primary"}`,
  ];

  if (chatState.topic) {
    systemLines.push(`Group topic: ${chatState.topic}`);
  }

  if (job.onlyNotifyIfTriggered) {
    systemLines.push(
      "",
      "CRITICAL CONDITIONAL ALERT PROTOCOL:",
      "1. First gather fresh live facts using your tools (e.g. get_weather, calendar_list_events, whatsapp_digest, shelly_get_status, web_search).",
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
        clearModelCooldown(usedModel);
        break;
      } catch (err) {
        if (isRetryableModelError(err)) {
          const { durationMs, reason } = getCooldownDurationForError(err);
          markModelCooldown(usedModel, reason, durationMs);
          if (modelIdx + 1 < candidates.length) {
            modelIdx += 1;
            usedModel = candidates[modelIdx];
            continue;
          }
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
        config: {
          systemInstruction,
          abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        },
      });
      clearModelCooldown(usedModel);
      lastErr = null;
      break;
    } catch (err) {
      lastErr = err;
      if (!isRetryableModelError(err)) {
        throw err;
      }
      const { durationMs, reason } = getCooldownDurationForError(err);
      markModelCooldown(usedModel, reason, durationMs);
    }
  }
  if (lastErr) throw lastErr;

  return {
    text: response?.text?.trim() || "לא הצלחתי להפיק סיכום.",
    model: usedModel,
    usage: response?.usageMetadata || null,
  };
}
