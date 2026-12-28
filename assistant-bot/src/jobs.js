import fs from "node:fs";
import path from "node:path";
import { Cron } from "croner";
import { TIMEZONE, formatLocalDateTime } from "./reminders.js";
import {
  appendHistory,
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

/**
 * Validates a 5-field Cron expression in the bot's local timezone and enforces
 * a minimum interval guardrail to prevent over-polling / quota exhaustion.
 */
export function validateCronExpression(cronExpr) {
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

  return {
    ok: true,
    normalizedCron: clean,
    nextRunIso: nextRuns[0].toISOString(),
    nextRunLocal: formatLocalDateTime(nextRuns[0].toISOString()),
  };
}

export function getNextRunLocal(cronExpr) {
  try {
    const cron = new Cron(cronExpr, { timezone: TIMEZONE, paused: true });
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

export function listChatJobs(chatId) {
  return loadAllJobs()
    .filter((j) => String(j.chatId) === String(chatId))
    .map((j) => ({
      ...j,
      nextRunLocal: j.enabled ? getNextRunLocal(j.cron) : "(מושהה)",
    }));
}

export function addJob(
  chatId,
  { name, cron, prompt, onlyNotifyIfTriggered = true, author = "" } = {}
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

  const check = validateCronExpression(cron);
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
    nextRunLocal: check.nextRunLocal,
  };
}

export function toggleChatJobByIndex(chatId, oneBasedIndex, enabled) {
  const chatJobs = listChatJobs(chatId);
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

  return {
    ...found,
    nextRunLocal: found.enabled ? getNextRunLocal(found.cron) : "(מושהה)",
  };
}

export function deleteChatJobByIndex(chatId, oneBasedIndex) {
  const chatJobs = listChatJobs(chatId);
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
  { ignoreCondition = false, existingChatState = null } = {}
) {
  const chatJobs = listChatJobs(chatId);
  const idx = Number(oneBasedIndex) - 1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= chatJobs.length) {
    return null;
  }
  return executeJobById(chatJobs[idx].id, {
    manual: true,
    ignoreCondition,
    existingChatState,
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
  if (!job.enabled) return;

  try {
    const task = new Cron(
      job.cron,
      { timezone: TIMEZONE, protect: true },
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
    if (job.enabled) {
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
