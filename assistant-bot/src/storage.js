import fs from "node:fs";
import path from "node:path";

const DATA_DIR = path.resolve("data");
const CHATS_DIR = path.join(DATA_DIR, "chats");
const KNOWLEDGE_DIR = path.join(DATA_DIR, "knowledge");

// Per-chat async lock chains to serialize state read-modify-write operations
const chatLocks = new Map();

function ensureDirs() {
  fs.mkdirSync(CHATS_DIR, { recursive: true });
  fs.mkdirSync(KNOWLEDGE_DIR, { recursive: true });
}

ensureDirs();

/**
 * Atomically writes JSON to disk via temp file + rename so concurrent readers
 * or container restarts never observe a half-written/corrupted file.
 */
export function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });

  const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}`;
  const tmpPath = `${filePath}.${suffix}.tmp`;
  const payload = JSON.stringify(data, null, 2);

  try {
    fs.writeFileSync(tmpPath, payload, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Serializes async operations targeting the same chatId while allowing
 * different chats to run concurrently.
 */
export async function withChatLock(chatId, fn) {
  const key = String(chatId);
  const prev = chatLocks.get(key) || Promise.resolve();

  let releaseCurrent;
  const current = new Promise((resolve) => {
    releaseCurrent = resolve;
  });

  const chain = prev.catch(() => {}).then(() => current);
  chatLocks.set(key, chain);

  try {
    await prev.catch(() => {});
    return await fn();
  } finally {
    releaseCurrent();
    if (chatLocks.get(key) === chain) {
      chatLocks.delete(key);
    }
  }
}

function getChatFilePath(chatId) {
  return path.join(CHATS_DIR, `${String(chatId)}.json`);
}

export function getKnowledgeDir(chatId) {
  const dir = path.join(KNOWLEDGE_DIR, String(chatId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function isAdminChat(chatId) {
  const raw = process.env.ADMIN_CHAT_IDS || "";
  if (!raw.trim()) return false;
  const ids = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.includes(String(chatId));
}

export function getChatTitlesMap() {
  ensureDirs();
  const map = new Map();
  try {
    const files = fs.readdirSync(CHATS_DIR).filter((f) => f.endsWith(".json"));
    for (const file of files) {
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(CHATS_DIR, file), "utf8")
        );
        const id = String(parsed.chatId || file.replace(/\.json$/, ""));
        if (id && parsed.title) {
          map.set(id, String(parsed.title));
        }
      } catch {
        // ignore unreadable chat file
      }
    }
  } catch {
    // ignore missing dir
  }
  return map;
}

export function loadChatState(chatId, fallbackTitle = "", isPrivate = false) {
  const filePath = getChatFilePath(chatId);
  if (fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (fallbackTitle && !parsed.title) {
        parsed.title = fallbackTitle;
      }
      return parsed;
    } catch (err) {
      console.error(`Failed to read chat state for ${chatId}:`, err.message);
    }
  }

  return {
    chatId: String(chatId),
    title: fallbackTitle || (isPrivate ? "Private Chat" : "Group Chat"),
    topic: "",
    mode: isPrivate ? "all" : "mention",
    model: "",
    sheetId: "",
    docId: "",
    calendarId: "",
    linkedFiles: [],
    searchEnabled: process.env.ENABLE_GOOGLE_SEARCH === "true",
    waWatchedGroups: null,
    waLastDigestTimestamp: 0,
    notes: [],
    history: [],
    usage: createEmptyUsage(),
  };
}

function createEmptyUsage() {
  const today = new Date().toISOString().slice(0, 10);
  return {
    totalRequests: 0,
    promptTokens: 0,
    candidatesTokens: 0,
    totalTokens: 0,
    todayDate: today,
    todayRequests: 0,
    todayTokens: 0,
    todayRateLimits: 0,
    lastRateLimitAt: null,
    lastRequest: null,
  };
}

export function recordRateLimit(state) {
  const today = new Date().toISOString().slice(0, 10);
  if (!state.usage) {
    state.usage = createEmptyUsage();
  }
  if (state.usage.todayDate !== today) {
    state.usage.todayDate = today;
    state.usage.todayRequests = 0;
    state.usage.todayTokens = 0;
    state.usage.todayRateLimits = 0;
  }
  state.usage.todayRateLimits = Number(state.usage.todayRateLimits || 0) + 1;
  state.usage.lastRateLimitAt = new Date().toISOString();
  saveChatState(state);
}

export function recordUsage(state, modelUsed, usageMetadata) {
  const today = new Date().toISOString().slice(0, 10);
  if (!state.usage) {
    state.usage = createEmptyUsage();
  }
  if (state.usage.todayDate !== today) {
    state.usage.todayDate = today;
    state.usage.todayRequests = 0;
    state.usage.todayTokens = 0;
    state.usage.todayRateLimits = 0;
  }

  const promptTokens = Number(usageMetadata?.promptTokenCount || 0);
  const candidatesTokens = Number(usageMetadata?.candidatesTokenCount || 0);
  const totalTokens = Number(
    usageMetadata?.totalTokenCount || promptTokens + candidatesTokens
  );

  state.usage.totalRequests += 1;
  state.usage.promptTokens += promptTokens;
  state.usage.candidatesTokens += candidatesTokens;
  state.usage.totalTokens += totalTokens;
  state.usage.todayRequests += 1;
  state.usage.todayTokens += totalTokens;
  state.usage.lastRequest = {
    model: modelUsed,
    promptTokens,
    candidatesTokens,
    totalTokens,
    timestamp: new Date().toISOString(),
  };

  saveChatState(state);
}

export function getGlobalUsage() {
  ensureDirs();
  const today = new Date().toISOString().slice(0, 10);
  const files = fs.readdirSync(CHATS_DIR).filter((f) => f.endsWith(".json"));
  const summary = {
    chatsCount: files.length,
    todayRequests: 0,
    todayTokens: 0,
    totalRequests: 0,
    totalTokens: 0,
  };

  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(CHATS_DIR, file), "utf8"));
      if (!data.usage) continue;
      summary.totalRequests += Number(data.usage.totalRequests || 0);
      summary.totalTokens += Number(data.usage.totalTokens || 0);
      if (data.usage.todayDate === today) {
        summary.todayRequests += Number(data.usage.todayRequests || 0);
        summary.todayTokens += Number(data.usage.todayTokens || 0);
      }
    } catch {
      // ignore corrupted file
    }
  }

  return summary;
}

export function saveChatState(state) {
  ensureDirs();
  const filePath = getChatFilePath(state.chatId);
  writeJsonAtomic(filePath, state);
}

export function appendHistory(state, role, text, author = "", maxMessages = 40) {
  if (!text || !text.trim()) return;
  state.history.push({
    role,
    text: text.trim(),
    author,
    timestamp: new Date().toISOString(),
  });
  if (state.history.length > maxMessages) {
    state.history = state.history.slice(-maxMessages);
  }
  saveChatState(state);
}

export function addNote(state, text, author = "") {
  const note = {
    id: Date.now(),
    text: text.trim(),
    author,
    createdAt: new Date().toISOString(),
  };
  state.notes.push(note);
  saveChatState(state);
  return note;
}

export function deleteNoteByIndex(state, oneBasedIndex) {
  const idx = oneBasedIndex - 1;
  if (idx < 0 || idx >= state.notes.length) {
    return null;
  }
  const [removed] = state.notes.splice(idx, 1);
  saveChatState(state);
  return removed;
}

/**
 * Tracks a linked or newly created Google Sheet / Doc on the chat state,
 * setting it as the active default `sheetId` / `docId` while keeping a history
 * of multiple files associated with the chat.
 */
export function rememberLinkedFile(state, { id, title = "", type = "sheet", url = "" }) {
  if (!id) return;
  if (!Array.isArray(state.linkedFiles)) {
    state.linkedFiles = [];
  }

  if (type === "sheet") {
    state.sheetId = id;
  } else if (type === "doc") {
    state.docId = id;
  }

  const resolvedUrl =
    url ||
    (type === "doc"
      ? `https://docs.google.com/document/d/${id}/edit`
      : `https://docs.google.com/spreadsheets/d/${id}/edit`);

  const existing = state.linkedFiles.find((f) => f.id === id);
  if (existing) {
    if (title) existing.title = title;
    existing.url = resolvedUrl;
    existing.updatedAt = new Date().toISOString();
  } else {
    state.linkedFiles.unshift({
      id,
      title: title || id,
      type,
      url: resolvedUrl,
      linkedAt: new Date().toISOString(),
    });
    if (state.linkedFiles.length > 25) {
      state.linkedFiles = state.linkedFiles.slice(0, 25);
    }
  }

  saveChatState(state);
}

export function saveKnowledgeFile(chatId, fileName, content) {
  const dir = getKnowledgeDir(chatId);
  const safeName = fileName.replace(/[^a-zA-Z0-9._\-\u0590-\u05FF ]/g, "_");
  const fullPath = path.join(dir, safeName);
  const suffix = `${process.pid}.${Date.now()}.tmp`;
  const tmpPath = `${fullPath}.${suffix}`;
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, fullPath);
  return fullPath;
}

const KNOWLEDGE_EXT_RE = /\.(txt|md|json|csv)$/i;

/**
 * Lists uploaded knowledge files for a chat with lightweight metadata (name, size,
 * short preview) so the system prompt stays small and files are loaded on demand.
 */
export function listKnowledgeFiles(chatId) {
  const dir = getKnowledgeDir(chatId);
  const files = fs
    .readdirSync(dir)
    .filter((f) => KNOWLEDGE_EXT_RE.test(f))
    .sort();

  const items = [];
  for (const name of files) {
    const fullPath = path.join(dir, name);
    try {
      const content = fs.readFileSync(fullPath, "utf8").trim();
      const preview = content
        .slice(0, 140)
        .replace(/\s+/g, " ")
        .trim();
      items.push({
        name,
        sizeChars: content.length,
        preview: content.length > 140 ? `${preview}...` : preview,
      });
    } catch {
      // ignore unreadable file
    }
  }
  return items;
}

/**
 * Reads a knowledge file on demand for a given chat, preventing path traversal.
 * Supports optional keyword search (`query`) or paginated reading (`offset`, `maxChars`).
 */
export function readKnowledgeFile(
  chatId,
  fileName,
  { query = "", offset = 0, maxChars = 25000 } = {}
) {
  const dir = getKnowledgeDir(chatId);
  const files = fs
    .readdirSync(dir)
    .filter((f) => KNOWLEDGE_EXT_RE.test(f))
    .sort();

  if (files.length === 0) {
    return { ok: false, error: "No knowledge files are uploaded in this chat." };
  }

  const requested = path.basename(String(fileName || "").trim());
  if (!requested) {
    return {
      ok: false,
      error: "Please specify a file_name.",
      availableFiles: files,
    };
  }

  // Exact match first, then case-insensitive exact, then substring match
  const lowerReq = requested.toLowerCase();
  const matched =
    files.find((f) => f === requested) ||
    files.find((f) => f.toLowerCase() === lowerReq) ||
    files.find((f) => f.toLowerCase().includes(lowerReq));

  if (!matched) {
    return {
      ok: false,
      error: `Knowledge file "${requested}" not found.`,
      availableFiles: files,
    };
  }

  const fullPath = path.join(dir, matched);
  const resolvedDir = path.resolve(dir);
  const resolvedFile = path.resolve(fullPath);
  if (!resolvedFile.startsWith(resolvedDir + path.sep)) {
    return { ok: false, error: "Invalid file path." };
  }

  const content = fs.readFileSync(resolvedFile, "utf8");
  const safeLimit = Math.min(40000, Math.max(500, Number(maxChars) || 25000));
  const cleanQuery = String(query || "").trim();

  if (cleanQuery) {
    const lines = content.split(/\r?\n/);
    const qLower = cleanQuery.toLowerCase();
    const keepIndices = new Set();

    lines.forEach((line, idx) => {
      if (line.toLowerCase().includes(qLower)) {
        for (
          let k = Math.max(0, idx - 3);
          k <= Math.min(lines.length - 1, idx + 4);
          k++
        ) {
          keepIndices.add(k);
        }
      }
    });

    if (keepIndices.size === 0) {
      return {
        ok: true,
        fileName: matched,
        totalChars: content.length,
        query: cleanQuery,
        matchCount: 0,
        content: "",
        hint: "No lines matched that query. Try a broader keyword or omit query to read from the beginning.",
      };
    }

    const sorted = [...keepIndices].sort((a, b) => a - b);
    const snippets = [];
    let lastIdx = -2;
    for (const idx of sorted) {
      if (lastIdx >= 0 && idx > lastIdx + 1) {
        snippets.push("...");
      }
      snippets.push(lines[idx]);
      lastIdx = idx;
    }

    const joined = snippets.join("\n");
    const clipped =
      joined.length > safeLimit
        ? `${joined.slice(0, safeLimit)}\n...[truncated]`
        : joined;

    return {
      ok: true,
      fileName: matched,
      totalChars: content.length,
      query: cleanQuery,
      matchLines: sorted.length,
      content: clipped,
    };
  }

  const safeOffset = Math.max(0, Number(offset) || 0);
  const slice = content.slice(safeOffset, safeOffset + safeLimit);
  const hasMore = safeOffset + slice.length < content.length;

  return {
    ok: true,
    fileName: matched,
    totalChars: content.length,
    offset: safeOffset,
    returnedChars: slice.length,
    hasMore,
    nextOffset: hasMore ? safeOffset + slice.length : null,
    content: slice,
  };
}

export function loadKnowledgeText(chatId, maxTotalChars = 120000) {
  const dir = getKnowledgeDir(chatId);
  const files = fs
    .readdirSync(dir)
    .filter((f) => KNOWLEDGE_EXT_RE.test(f))
    .sort();

  if (files.length === 0) return "";

  let total = 0;
  const sections = [];

  for (const file of files) {
    const fullPath = path.join(dir, file);
    let content = "";
    try {
      content = fs.readFileSync(fullPath, "utf8").trim();
    } catch {
      continue;
    }
    if (!content) continue;

    const remaining = maxTotalChars - total;
    if (remaining <= 0) break;

    const clipped =
      content.length > remaining
        ? `${content.slice(0, remaining)}\n...[truncated]`
        : content;

    sections.push(`--- File: ${file} ---\n${clipped}`);
    total += clipped.length;
  }

  return sections.join("\n\n");
}
