import fs from "node:fs";
import path from "node:path";

const DATA_DIR = path.resolve("data");
const CHATS_DIR = path.join(DATA_DIR, "chats");
const KNOWLEDGE_DIR = path.join(DATA_DIR, "knowledge");

function ensureDirs() {
  fs.mkdirSync(CHATS_DIR, { recursive: true });
  fs.mkdirSync(KNOWLEDGE_DIR, { recursive: true });
}

ensureDirs();

function getChatFilePath(chatId) {
  return path.join(CHATS_DIR, `${String(chatId)}.json`);
}

export function getKnowledgeDir(chatId) {
  const dir = path.join(KNOWLEDGE_DIR, String(chatId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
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
  fs.writeFileSync(filePath, JSON.stringify(state, null, 2), "utf8");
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

export function saveKnowledgeFile(chatId, fileName, content) {
  const dir = getKnowledgeDir(chatId);
  const safeName = fileName.replace(/[^a-zA-Z0-9._\-\u0590-\u05FF ]/g, "_");
  const fullPath = path.join(dir, safeName);
  fs.writeFileSync(fullPath, content, "utf8");
  return fullPath;
}

export function loadKnowledgeText(chatId, maxTotalChars = 120000) {
  const dir = getKnowledgeDir(chatId);
  const files = fs
    .readdirSync(dir)
    .filter((f) => /\.(txt|md|json|csv)$/i.test(f))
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
