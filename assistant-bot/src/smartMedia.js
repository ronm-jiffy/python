import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./storage.js";

const DATA_DIR = path.resolve("data");
const WATCHLIST_FILE = path.join(DATA_DIR, "media-watchlist.json");

const DEFAULT_BASE_URLS = [
  "http://host.docker.internal:8088",
  "http://172.17.0.1:8088",
  "http://127.0.0.1:8088",
];

let resolvedBaseUrl = null;
let rpcSeq = 1;

export function getCandidateBaseUrls() {
  const envUrl = (process.env.SMART_MEDIA_URL || "").trim().replace(/\/+$/, "");
  const list = [];
  if (envUrl) list.push(envUrl);
  if (resolvedBaseUrl && !list.includes(resolvedBaseUrl)) {
    list.unshift(resolvedBaseUrl);
  }
  for (const u of DEFAULT_BASE_URLS) {
    if (!list.includes(u)) list.push(u);
  }
  return list;
}

export function resetSmartMediaUrlCache() {
  resolvedBaseUrl = null;
}

async function fetchWithFallback(endpointPath, options = {}, timeoutMs = 15000) {
  const bases = getCandidateBaseUrls();
  let lastErr = null;

  for (const base of bases) {
    try {
      const res = await fetch(`${base}${endpointPath}`, {
        ...options,
        signal: AbortSignal.timeout(timeoutMs),
      });
      resolvedBaseUrl = base;
      return { res, baseUrl: base };
    } catch (err) {
      lastErr = err;
      // Only fall back to next candidate URL on connection/DNS failure, not timeout during a valid call
      const isTimeout = err?.name === "TimeoutError" || err?.name === "AbortError";
      if (isTimeout && base === resolvedBaseUrl) {
        throw err;
      }
    }
  }

  throw new Error(
    `לא ניתן להתחבר ל-smart-media על ה-NUC (${bases[0]}): ${lastErr?.message || "connection failed"}`
  );
}

/**
 * Calls a tool exposed by smart-media's Streamable HTTP MCP server (POST /mcp).
 */
export async function callSmartMediaTool(toolName, args = {}, { timeoutMs } = {}) {
  const longOp =
    toolName === "play_on_tv" ||
    toolName === "search_media" ||
    toolName === "get_recommendations" ||
    toolName === "get_continue_watching" ||
    toolName === "set_subtitles" ||
    toolName === "download_to_server" ||
    toolName === "diagnose_earc";
  const effectiveTimeout = timeoutMs || (longOp ? 35000 : 12000);

  const payload = {
    jsonrpc: "2.0",
    id: rpcSeq++,
    method: "tools/call",
    params: {
      name: toolName,
      arguments: args || {},
    },
  };

  const { res } = await fetchWithFallback(
    "/mcp",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify(payload),
    },
    effectiveTimeout
  );

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      `smart-media MCP HTTP ${res.status}: ${data?.error?.message || data?.detail || ""}`
    );
  }
  if (data?.error) {
    throw new Error(
      `smart-media MCP error: ${data.error.message || JSON.stringify(data.error)}`
    );
  }

  const result = data?.result || {};
  if (result.isError) {
    const errText =
      result.content?.[0]?.text || "smart-media tool returned an error.";
    return { ok: false, error: errText.replace(/^Error:\s*/i, "") };
  }

  if (result.structuredContent && typeof result.structuredContent === "object") {
    return { ok: true, ...result.structuredContent };
  }

  const rawText = result.content?.[0]?.text || "";
  try {
    const parsed = JSON.parse(rawText);
    return typeof parsed === "object" && parsed !== null
      ? { ok: true, ...parsed }
      : { ok: true, result: parsed };
  } catch {
    return { ok: true, text: rawText };
  }
}

export async function getSmartMediaHealth() {
  const { res, baseUrl } = await fetchWithFallback("/api/health", { method: "GET" }, 5000);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`smart-media health HTTP ${res.status}`);
  }
  return { ...data, baseUrl };
}

// ---------------------------------------------------------------------------
// Persistent Household Watchlist (data/media-watchlist.json)
// ---------------------------------------------------------------------------

export function loadWatchlist() {
  if (!fs.existsSync(WATCHLIST_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(WATCHLIST_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error("Failed to load media-watchlist.json:", err.message);
    return [];
  }
}

function saveWatchlist(list) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeJsonAtomic(WATCHLIST_FILE, list);
}

export function listWatchlist({ mediaType = "all" } = {}) {
  const filter = String(mediaType || "all").toLowerCase();
  const all = loadWatchlist();
  const filtered =
    filter === "movie" || filter === "series"
      ? all.filter((item) => item.mediaType === filter)
      : all;

  return {
    ok: true,
    count: filtered.length,
    items: filtered.map((item, idx) => ({
      index: idx + 1,
      ...item,
    })),
  };
}

/**
 * Adds a movie or series to the household Watchlist.
 * If `imdbId` is omitted and `query` is provided, optionally resolves exact
 * metadata via smart-media's `search_media` MCP tool.
 */
export async function addToWatchlist({
  query = "",
  imdbId = "",
  title = "",
  year = "",
  mediaType = "auto",
  note = "",
  addedBy = "",
  resolveRemote = true,
} = {}) {
  let cleanImdb = String(imdbId || "").trim();
  let cleanTitle = String(title || "").trim();
  let cleanYear = String(year || "").trim();
  let cleanType = String(mediaType || "auto").trim().toLowerCase();
  const cleanQuery = String(query || cleanTitle || "").trim();

  if (!cleanImdb && !cleanQuery) {
    return { ok: false, error: "Please provide a movie/series title or imdb_id." };
  }

  if (!cleanImdb && resolveRemote && cleanQuery) {
    try {
      const searchType =
        cleanType === "movie" || cleanType === "series" ? cleanType : "all";
      const searchRes = await callSmartMediaTool("search_media", {
        query: cleanQuery,
        media_type: searchType,
        limit: 5,
      });
      const top = searchRes?.ok && Array.isArray(searchRes.results) ? searchRes.results[0] : null;
      if (top) {
        cleanImdb = String(top.imdb_id || "").trim();
        cleanTitle = String(top.name || cleanTitle || cleanQuery).trim();
        cleanYear = String(top.year || cleanYear || "").trim();
        cleanType = String(top.media_type || cleanType || "movie").toLowerCase();
      }
    } catch (err) {
      console.warn("Watchlist metadata lookup skipped:", err.message);
    }
  }

  if (!cleanTitle) cleanTitle = cleanQuery || cleanImdb;
  if (cleanType !== "movie" && cleanType !== "series") cleanType = "movie";

  const list = loadWatchlist();
  const lowerTitle = cleanTitle.toLowerCase();
  const existingIdx = list.findIndex(
    (item) =>
      (cleanImdb && item.imdbId && item.imdbId === cleanImdb) ||
      item.title.toLowerCase() === lowerTitle
  );

  const nowIso = new Date().toISOString();
  if (existingIdx !== -1) {
    const existing = list[existingIdx];
    if (cleanImdb && !existing.imdbId) existing.imdbId = cleanImdb;
    if (cleanYear && !existing.year) existing.year = cleanYear;
    if (note.trim()) existing.note = note.trim();
    existing.updatedAt = nowIso;
    saveWatchlist(list);
    return {
      ok: true,
      alreadyExisted: true,
      item: existing,
      totalCount: list.length,
    };
  }

  const record = {
    imdbId: cleanImdb,
    title: cleanTitle,
    year: cleanYear,
    mediaType: cleanType,
    note: String(note || "").trim(),
    addedBy: String(addedBy || "").trim(),
    addedAt: nowIso,
  };

  list.unshift(record);
  saveWatchlist(list);

  return {
    ok: true,
    alreadyExisted: false,
    item: record,
    totalCount: list.length,
  };
}

export function removeFromWatchlist({ index = null, imdbId = "", query = "" } = {}) {
  const list = loadWatchlist();
  if (list.length === 0) {
    return { ok: false, error: "רשימת הצפייה ריקה." };
  }

  let targetIdx = -1;
  if (index !== null && index !== undefined && Number.isInteger(Number(index))) {
    const idx = Number(index) - 1;
    if (idx >= 0 && idx < list.length) {
      targetIdx = idx;
    }
  }

  if (targetIdx === -1 && imdbId) {
    const cleanId = String(imdbId).trim();
    targetIdx = list.findIndex((it) => it.imdbId === cleanId);
  }

  if (targetIdx === -1 && query) {
    const q = String(query).trim().toLowerCase();
    targetIdx = list.findIndex((it) => it.title.toLowerCase() === q);
    if (targetIdx === -1) {
      targetIdx = list.findIndex((it) => it.title.toLowerCase().includes(q));
    }
  }

  if (targetIdx === -1) {
    return {
      ok: false,
      error: "לא נמצא כותר מתאים להסרה מרשימת הצפייה.",
      items: list.map((it, i) => ({ index: i + 1, title: it.title, imdbId: it.imdbId })),
    };
  }

  const [removed] = list.splice(targetIdx, 1);
  saveWatchlist(list);

  return {
    ok: true,
    removed,
    remainingCount: list.length,
  };
}

// ---------------------------------------------------------------------------
// Clean Mobile Formatting Helpers for /tv
// ---------------------------------------------------------------------------

function formatSecondsHms(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(rem)}` : `${m}:${pad(rem)}`;
}

export function formatWatchlistMarkdown(res) {
  const items = res?.items || [];
  if (items.length === 0) {
    return "🎬 **רשימת הצפייה ריקה כרגע.**\nאפשר פשוט לכתוב לי למשל: *\"תשמור לי את הסרט Inception לצפייה\"*";
  }

  const lines = [`🎬 **רשימת צפייה שמורה (${items.length})**`, ""];
  for (const it of items) {
    const icon = it.mediaType === "series" ? "📺" : "🎬";
    const yr = it.year ? ` (${it.year})` : "";
    const notePart = it.note ? ` — *${it.note}*` : "";
    const whoPart = it.addedBy ? ` · ${it.addedBy}` : "";
    lines.push(`${it.index}. ${icon} **${it.title}**${yr}${notePart}${whoPart}`);
  }
  return lines.join("\n");
}

export function formatTvStatusMarkdown(status, cwItems = [], watchlistCount = 0) {
  const tvDot = status?.tv_online ? "🟢" : "⚫";
  const tsDot = status?.torrserver_online ? "🟢" : "🔴";
  const state = status?.status || "idle";

  const lines = [
    `📺 **smart-media** · טלוויזיה ${tvDot} · מנוע P2P ${tsDot}`,
    "",
  ];

  if (state !== "idle" && state !== "stopped" && status?.title) {
    const epTag =
      status.media_type === "series" && status.season && status.episode
        ? ` S${String(status.season).padStart(2, "0")}E${String(status.episode).padStart(2, "0")}`
        : "";
    const pb = status.playback || {};
    const posStr =
      pb.duration_sec > 0
        ? `${formatSecondsHms(pb.position_sec)} / ${formatSecondsHms(pb.duration_sec)}`
        : "";
    const subName = status.subtitle?.name || status.subtitle?.lang || "";

    lines.push(`> ▶️ **${status.title}${epTag}** — \`${state}\``);
    if (posStr) lines.push(`> ⏱️ מיקום: \`${posStr}\``);
    if (subName) lines.push(`> 💬 כתוביות: ${subName}`);
    if (status.error) lines.push(`> ⚠️ שגיאה: ${status.error}`);
  } else {
    lines.push("> 💤 אין ניגון פעיל כרגע.");
  }

  if (Array.isArray(cwItems) && cwItems.length > 0) {
    lines.push("", "**▶️ המשך צפייה:**");
    for (const item of cwItems.slice(0, 5)) {
      const ep =
        item.media_type === "series" && item.season && item.episode
          ? ` S${String(item.season).padStart(2, "0")}E${String(item.episode).padStart(2, "0")}`
          : "";
      const pct =
        !item.is_next_episode && item.progress_pct > 1
          ? ` · \`${Math.round(item.progress_pct)}%\``
          : item.is_next_episode
            ? " · פרק הבא"
            : "";
      lines.push(`• **${item.title}${ep}**${pct}`);
    }
  }

  lines.push(
    "",
    `🔖 ברשימת הצפייה: \`${watchlistCount}\` (להצגה: \`/tv list\`)`,
    "פקודות מהירות: `/tv pause` · `/tv play` · `/tv stop` · `/tv on` · `/tv off`"
  );

  return lines.join("\n");
}
