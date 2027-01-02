import fs from "node:fs";
import path from "node:path";
import { Cron } from "croner";
import { TIMEZONE, formatLocalDateTime } from "./reminders.js";
import {
  appendHistory,
  getChatTitlesMap,
  loadChatState,
  recordUsage,
  withChatLock,
  writeJsonAtomic,
} from "./storage.js";
import { sendFormattedMarkdown } from "./telegramFormat.js";

const DATA_DIR = path.resolve("data");
const JOBS_FILE = path.join(DATA_DIR, "jobs.json");

export const MAX_JOBS_PER_CHAT = 15;
export const MIN_INTERVAL_MINUTES = 30;
export const NO_ALERT_SENTINEL = "[[NO_ALERT]]";

// Active croner instances keyed by job.id
const activeCronTasks = new Map();
// In-memory lock to prevent overlapping executions of the same job
const runningJobIds = new Set();

let runtimeBot = null;
let runtimeAgentExecutor = null;

function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

export function loadAllJobs() {
  ensureDataDir();
  if (!fs.existsSync(JOBS_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(JOBS_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error("Failed to load jobs:", err.message);
    return [];
  }
}

function saveAllJobs(list) {
  ensureDataDir();
  writeJsonAtomic(JOBS_FILE, list);
}

function getCurrentMinuteSlot() {
  // Produces YYYY-MM-DDTHH:MM in configured local timezone to prevent duplicate runs on restart
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(new Date());
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}-${map.month}-${map.day}T${map.hour}:${map.minute}`;
}

function localEndOfDayToIso(yyyyMmDd) {
  const [y, m, d] = yyyyMmDd.split("-").map(Number);
  const guessMs = Date.UTC(y, m - 1, d, 23, 59, 59);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(new Date(guessMs));
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hr = map.hour === "24" ? 0 : Number(map.hour);
  const localAsUtcMs = Date.UTC(
    Number(map.year),
    Number(map.month) - 1,
    Number(map.day),
    hr,
    Number(map.minute),
    Number(map.second)
  );
  const offsetMs = localAsUtcMs - guessMs;
  return new Date(guessMs - offsetMs).toISOString();
}

export function parseStopAt(stopAt) {
  if (stopAt === undefined || stopAt === null || String(stopAt).trim() === "") {
    return { ok: true, stopAtIso: null };
  }
  const raw = String(stopAt).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const iso = localEndOfDayToIso(raw);
    const ts = Date.parse(iso);
    if (Number.isNaN(ts)) {
      return { ok: false, error: `Invalid stop_at date: "${raw}".` };
    }
    return { ok: true, stopAtIso: iso };
  }
  const ts = Date.parse(raw);
  if (Number.isNaN(ts)) {
    return {
      ok: false,
      error: `Invalid stop_at format: "${raw}". Use YYYY-MM-DD (e.g. '2027-01-08') or ISO-8601 timestamp.`,
    };
  }
  return { ok: true, stopAtIso: new Date(ts).toISOString() };
}

export function isJobExpired(job) {
  if (!job?.stopAtIso) return false;
  const ts = Date.parse(job.stopAtIso);
  return !Number.isNaN(ts) && Date.now() > ts;
}

/**
 * Validates a 5-field Cron expression in the bot's local timezone and enforces
 * a minimum interval guardrail to prevent over-polling / quota exhaustion.
 */
export function validateCronExpression(cronExpr, { stopAt = null } = {}) {
  const clean = String(cronExpr || "").trim().replace(/\s+/g, " ");
  if (!clean) {
    return { ok: false, error: "Cron expression cannot be empty." };
  }

  const fields = clean.split(" ");
  if (fields.length !== 5) {
    return {
      ok: false,
      error:
        "Cron expression must have exactly 5 fields: 'minute hour day-of-month month day-of-week' (e.g. '0 18 * * *' for daily at 18:00).",
    };
  }

  const parsedStop = parseStopAt(stopAt);
  if (!parsedStop.ok) {
    return { ok: false, error: parsedStop.error };
  }
  const stopAtIso = parsedStop.stopAtIso;
  if (stopAtIso && Date.parse(stopAtIso) <= Date.now()) {
    return { ok: false, error: "stop_at must be in the future." };
  }

  let cron;
  try {
    cron = new Cron(clean, { timezone: TIMEZONE, paused: true });
  } catch (err) {
    return { ok: false, error: `Invalid cron expression: ${err.message}` };
  }

  const nextRuns = cron.nextRuns(2);
  cron.stop();

  if (!nextRuns || nextRuns.length === 0) {
    return { ok: false, error: "Cron expression has no upcoming run times." };
  }

  if (nextRuns.length >= 2) {
    const gapMs = nextRuns[1].getTime() - nextRuns[0].getTime();
    const minMs = MIN_INTERVAL_MINUTES * 60 * 1000;
    if (gapMs < minMs) {
      return {
        ok: false,
        error: `Schedule is too frequent (${Math.round(
          gapMs / 60000
        )} min interval). Minimum allowed interval is ${MIN_INTERVAL_MINUTES} minutes to protect API quota.`,
      };
    }
  }

  let firstRun = nextRuns[0];
  if (stopAtIso) {
    const bounded = new Cron(clean, {
      timezone: TIMEZONE,
      paused: true,
      stopAt: new Date(stopAtIso),
    });
    firstRun = bounded.nextRun();
    bounded.stop();
    if (!firstRun) {
      return {
        ok: false,
        error: "Cron expression has no upcoming run times before stop_at.",
      };
    }
  }

  return {
    ok: true,
    normalizedCron: clean,
    stopAtIso,
    stopAtLocal: stopAtIso ? formatLocalDateTime(stopAtIso) : null,
    nextRunIso: firstRun.toISOString(),
    nextRunLocal: formatLocalDateTime(firstRun.toISOString()),
  };
}

export function getNextRunLocal(cronExpr, stopAtIso = null) {
  try {
    const opts = { timezone: TIMEZONE, paused: true };
    if (stopAtIso) {
      opts.stopAt = new Date(stopAtIso);
    }
    const cron = new Cron(cronExpr, opts);
    const next = cron.nextRun();
    cron.stop();
    return next ? formatLocalDateTime(next.toISOString()) : "";
  } catch {
    return "";
  }
}

export function isSilentJobResponse(text) {
  const clean = String(text || "").trim();
  if (!clean) return true;
  return clean === NO_ALERT_SENTINEL || clean.includes(NO_ALERT_SENTINEL);
}

export function listChatJobs(chatId, { allChats = false } = {}) {
  const titles = allChats ? getChatTitlesMap() : null;
  return loadAllJobs()
    .filter((j) => allChats || String(j.chatId) === String(chatId))
    .map((j) => {
      const expired = isJobExpired(j);
      const next =
        !j.enabled
          ? "(מושהה)"
          : expired
            ? "(הסתיים)"
            : getNextRunLocal(j.cron, j.stopAtIso) || "(הסתיים)";
      return {
        ...j,
        ...(allChats
          ? { chatTitle: titles.get(String(j.chatId)) || String(j.chatId) }
          : {}),
        expired,
        stopAtLocal: j.stopAtIso ? formatLocalDateTime(j.stopAtIso) : null,
        nextRunLocal: next,
      };
    });
}

export function addJob(
  chatId,
  { name, cron, prompt, onlyNotifyIfTriggered = true, author = "", stopAt = null } = {}
) {
  const cleanName = String(name || "").trim();
  const cleanPrompt = String(prompt || "").trim();
  if (!cleanName) throw new Error("Job name is required.");
  if (!cleanPrompt) throw new Error("Job prompt/instructions are required.");

  const existingForChat = listChatJobs(chatId);
  if (existingForChat.length >= MAX_JOBS_PER_CHAT) {
    throw new Error(
      `Maximum of ${MAX_JOBS_PER_CHAT} scheduled jobs per chat reached. Delete an existing job first.`
    );
  }

  const check = validateCronExpression(cron, { stopAt });
  if (!check.ok) {
    throw new Error(check.error);
  }

  const job = {
    id: `job-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    chatId: String(chatId),
    name: cleanName,
    cron: check.normalizedCron,
    prompt: cleanPrompt,
    onlyNotifyIfTriggered: Boolean(onlyNotifyIfTriggered),
    enabled: true,
    ...(check.stopAtIso ? { stopAtIso: check.stopAtIso } : {}),
    author: String(author || "").trim(),
    createdAt: new Date().toISOString(),
    lastRunAt: null,
    lastRunSlot: null,
    lastNotifiedAt: null,
    lastStatus: "scheduled",
    lastError: null,
  };

  const all = loadAllJobs();
  all.push(job);
  saveAllJobs(all);
  syncJobSchedule(job);

  return {
    ...job,
    expired: false,
    stopAtLocal: check.stopAtLocal,
    nextRunLocal: check.nextRunLocal,
  };
}

export function toggleChatJobByIndex(
  chatId,
  oneBasedIndex,
  enabled,
  { allChats = false } = {}
) {
  const chatJobs = listChatJobs(chatId, { allChats });
  const idx = Number(oneBasedIndex) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= chatJobs.length) {
    return null;
  }
  const targetId = chatJobs[idx].id;
  const all = loadAllJobs();
  const found = all.find((j) => j.id === targetId);
  if (!found) return null;

  found.enabled = Boolean(enabled);
  saveAllJobs(all);
  syncJobSchedule(found);

  const expired = isJobExpired(found);
  return {
    ...found,
    expired,
    stopAtLocal: found.stopAtIso ? formatLocalDateTime(found.stopAtIso) : null,
    nextRunLocal: !found.enabled
      ? "(מושהה)"
      : expired
        ? "(הסתיים)"
        : getNextRunLocal(found.cron, found.stopAtIso) || "(הסתיים)",
  };
}

export function deleteChatJobByIndex(
  chatId,
  oneBasedIndex,
  { allChats = false } = {}
) {
  const chatJobs = listChatJobs(chatId, { allChats });
  const idx = Number(oneBasedIndex) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= chatJobs.length) {
    return null;
  }
  const target = chatJobs[idx];
  const remaining = loadAllJobs().filter((j) => j.id !== target.id);
  saveAllJobs(remaining);
  unscheduleJob(target.id);
  return target;
}

function updateJobMetadata(jobId, patch) {
  const all = loadAllJobs();
  const found = all.find((j) => j.id === jobId);
  if (!found) return;
  Object.assign(found, patch);
  saveAllJobs(all);
}

export async function executeJobById(
  jobId,
  {
    manual = false,
    ignoreCondition = false,
    existingChatState = null,
  } = {}
) {
  if (!runtimeBot || !runtimeAgentExecutor) {
    return { ok: false, error: "Jobs runtime is not initialized yet." };
  }

  const all = loadAllJobs();
  const job = all.find((j) => j.id === jobId);
  if (!job) {
    return { ok: false, error: "Job not found." };
  }

  if (!manual && !job.enabled) {
    return { ok: true, status: "skipped_disabled" };
  }

  if (!manual && isJobExpired(job)) {
    unscheduleJob(job.id);
    return { ok: true, status: "skipped_expired" };
  }

  const slot = getCurrentMinuteSlot();
  if (!manual && job.lastRunSlot === slot) {
    return { ok: true, status: "skipped_duplicate_slot" };
  }

  if (runningJobIds.has(job.id)) {
    return { ok: true, status: "skipped_already_running" };
  }

  runningJobIds.add(job.id);
  const runAtIso = new Date().toISOString();

  try {
    // Claim the minute slot before running so a crash/restart doesn't double-run
    if (!manual) {
      updateJobMetadata(job.id, {
        lastRunAt: runAtIso,
        lastRunSlot: slot,
        lastStatus: "running",
        lastError: null,
      });
    }

    const effectiveJob = ignoreCondition
      ? { ...job, onlyNotifyIfTriggered: false }
      : job;

    const runWithState = async () => {
      const state = existingChatState || loadChatState(job.chatId);
      const result = await runtimeAgentExecutor(state, effectiveJob);
      recordUsage(state, result.model, result.usage);

      const silent =
        effectiveJob.onlyNotifyIfTriggered && isSilentJobResponse(result.text);

      if (silent) {
        return { notified: false, text: "", model: result.model };
      }

      const cleaned = String(result.text || "")
        .replaceAll(NO_ALERT_SENTINEL, "")
        .trim();
      if (!cleaned) {
        return { notified: false, text: "", model: result.model };
      }

      const message = `🔔 **${job.name}**\n\n${cleaned}`;
      await sendFormattedMarkdown(
        (chunk, opts) => runtimeBot.api.sendMessage(job.chatId, chunk, opts),
        message
      );

      // Save alert to rolling history so the user can reply naturally to it
      appendHistory(state, "model", message, "Gemini");
      return { notified: true, text: cleaned, model: result.model };
    };

    const outcome = existingChatState
      ? await runWithState()
      : await withChatLock(job.chatId, runWithState);

    updateJobMetadata(job.id, {
      lastRunAt: runAtIso,
      ...(manual ? {} : { lastRunSlot: slot }),
      ...(outcome.notified ? { lastNotifiedAt: new Date().toISOString() } : {}),
      lastStatus: outcome.notified ? "notified" : "silent",
      lastError: null,
    });

    return {
      ok: true,
      jobName: job.name,
      notified: outcome.notified,
      status: outcome.notified ? "notified" : "silent",
      model: outcome.model,
    };
  } catch (err) {
    console.error(`Scheduled job ${job.id} (${job.name}) failed:`, err.message);
    updateJobMetadata(job.id, {
      lastRunAt: runAtIso,
      lastStatus: "error",
      lastError: String(err?.message || "Unknown error").slice(0, 300),
    });
    return { ok: false, jobName: job.name, error: err.message };
  } finally {
    runningJobIds.delete(job.id);
  }
}

export async function runChatJobByIndex(
  chatId,
  oneBasedIndex,
  { ignoreCondition = false, existingChatState = null, allChats = false } = {}
) {
  const chatJobs = listChatJobs(chatId, { allChats });
  const idx = Number(oneBasedIndex) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= chatJobs.length) {
    return null;
  }
  const target = chatJobs[idx];
  const sameChat = String(target.chatId) === String(chatId);
  return executeJobById(target.id, {
    manual: true,
    ignoreCondition,
    existingChatState: sameChat ? existingChatState : null,
  });
}

function unscheduleJob(jobId) {
  const existing = activeCronTasks.get(jobId);
  if (existing) {
    existing.stop();
    activeCronTasks.delete(jobId);
  }
}

function syncJobSchedule(job) {
  unscheduleJob(job.id);
  if (!runtimeBot || !runtimeAgentExecutor) return;
  if (!job.enabled || isJobExpired(job)) return;

  try {
    const opts = { timezone: TIMEZONE, protect: true };
    if (job.stopAtIso) {
      opts.stopAt = new Date(job.stopAtIso);
    }
    const task = new Cron(
      job.cron,
      opts,
      () => {
        executeJobById(job.id, { manual: false }).catch((err) => {
          console.error(`Cron callback error for ${job.id}:`, err.message);
        });
      }
    );
    activeCronTasks.set(job.id, task);
  } catch (err) {
    console.error(`Failed to schedule job ${job.id} (${job.cron}):`, err.message);
  }
}

export function startJobsLoop(bot, agentExecutor) {
  runtimeBot = bot;
  runtimeAgentExecutor = agentExecutor;

  const jobs = loadAllJobs();
  let scheduledCount = 0;
  for (const job of jobs) {
    if (job.enabled && !isJobExpired(job)) {
      syncJobSchedule(job);
      scheduledCount += 1;
    }
  }
  console.log(`Loaded ${jobs.length} recurring jobs (${scheduledCount} active).`);
}

export function stopJobsLoop() {
  for (const task of activeCronTasks.values()) {
    task.stop();
  }
  activeCronTasks.clear();
}
