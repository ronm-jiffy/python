import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./storage.js";

const DATA_DIR = path.resolve("data");
const TUYA_CACHE_FILE = path.join(DATA_DIR, "tuya-devices.json");
const REQUEST_TIMEOUT_MS = 12000;

const REGION_HOSTS = {
  eu: "https://openapi.tuyaeu.com",
  us: "https://openapi.tuyaus.com",
  cn: "https://openapi.tuyacn.com",
  in: "https://openapi.tuyain.com",
  we: "https://openapi-weaz.tuyaeu.com",
  ue: "https://openapi-ueaz.tuyaus.com",
};

let cachedToken = null;
let cachedTokenExpiresAt = 0;

// Pending delayed follow-up timers (e.g. fireplace 45s multi-attempt ignition pulses)
const pendingFollowUpTimers = new Map();

export const DEFAULT_FIREPLACE_ATTEMPTS = 2;

export function getFireplaceIntervalSec() {
  const raw =
    process.env.TUYA_FIREPLACE_INTERVAL_SEC ??
    process.env.TUYA_FIREPLACE_SECOND_TRIGGER_SEC;
  if (raw === undefined || raw === "") return 45;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : 45;
}

export function buildFollowUpOffsetsSec(attempts, intervalSec) {
  const safeAttempts = Math.min(5, Math.max(1, Math.round(Number(attempts) || 1)));
  const safeInterval = Math.min(180, Math.max(0, Math.round(Number(intervalSec) || 0)));
  if (safeAttempts <= 1 || safeInterval <= 0) return [];
  const offsets = [];
  for (let i = 1; i < safeAttempts; i++) {
    offsets.push(i * safeInterval);
  }
  return offsets;
}

export function isFireplaceTurnOnScene(name) {
  return /^turn\s+on\s+fireplace$/i.test(String(name || "").trim());
}

export function isFireplaceTurnOffScene(name) {
  return /^turn\s+off\s+fireplace$/i.test(String(name || "").trim());
}

export function cancelPendingFireplaceIgnition() {
  const timers = pendingFollowUpTimers.get("fireplace_on");
  if (Array.isArray(timers) && timers.length > 0) {
    for (const t of timers) clearTimeout(t);
    pendingFollowUpTimers.delete("fireplace_on");
    return timers.length;
  }
  return 0;
}

export function getTuyaConfig() {
  const accessId = (process.env.TUYA_ACCESS_ID || "").trim();
  const accessSecret = (process.env.TUYA_ACCESS_SECRET || "").trim();
  const uid = (process.env.TUYA_UID || "").trim();
  const region = (process.env.TUYA_REGION || "eu").trim().toLowerCase();
  const explicitBase = (process.env.TUYA_API_BASE || "").trim().replace(/\/+$/, "");
  const baseUrl = explicitBase || REGION_HOSTS[region] || REGION_HOSTS.eu;
  return { accessId, accessSecret, uid, region, baseUrl };
}

export function isTuyaConfigured() {
  const cfg = getTuyaConfig();
  return Boolean(cfg.accessId && cfg.accessSecret);
}

export function resetTuyaTokenCache() {
  cachedToken = null;
  cachedTokenExpiresAt = 0;
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

function hmacSha256Hex(secret, str) {
  return crypto
    .createHmac("sha256", secret)
    .update(str, "utf8")
    .digest("hex")
    .toUpperCase();
}

/**
 * Canonicalizes a path + query string with query params sorted alphabetically,
 * matching Tuya OpenAPI HMAC-SHA256 signature requirements.
 */
export function canonicalizeTuyaPath(pathWithQuery) {
  const qIdx = pathWithQuery.indexOf("?");
  if (qIdx === -1) return pathWithQuery;
  const pathname = pathWithQuery.slice(0, qIdx);
  const rawQuery = pathWithQuery.slice(qIdx + 1);
  const params = new URLSearchParams(rawQuery);
  const sortedKeys = [...new Set([...params.keys()])].sort();
  const parts = [];
  for (const key of sortedKeys) {
    for (const val of params.getAll(key)) {
      parts.push(`${key}=${val}`);
    }
  }
  return parts.length > 0 ? `${pathname}?${parts.join("&")}` : pathname;
}

export function computeTuyaSignature({
  accessId,
  accessSecret,
  accessToken = "",
  timestamp,
  method,
  pathWithQuery,
  bodyStr = "",
}) {
  const canonicalPath = canonicalizeTuyaPath(pathWithQuery);
  const contentHash = sha256Hex(bodyStr);
  const stringToSign = `${method.toUpperCase()}\n${contentHash}\n\n${canonicalPath}`;
  const signPayload = `${accessId}${accessToken}${timestamp}${stringToSign}`;
  return hmacSha256Hex(accessSecret, signPayload);
}

async function fetchTuyaAccessToken(forceRefresh = false) {
  const cfg = getTuyaConfig();
  if (!cfg.accessId || !cfg.accessSecret) {
    throw new Error(
      "Tuya is not configured (set TUYA_ACCESS_ID and TUYA_ACCESS_SECRET in .env)."
    );
  }

  if (!forceRefresh && cachedToken && Date.now() < cachedTokenExpiresAt - 60000) {
    return cachedToken;
  }

  const pathWithQuery = "/v1.0/token?grant_type=1";
  const t = String(Date.now());
  const sign = computeTuyaSignature({
    accessId: cfg.accessId,
    accessSecret: cfg.accessSecret,
    accessToken: "",
    timestamp: t,
    method: "GET",
    pathWithQuery,
    bodyStr: "",
  });

  const res = await fetch(`${cfg.baseUrl}${pathWithQuery}`, {
    method: "GET",
    headers: {
      client_id: cfg.accessId,
      sign,
      t,
      sign_method: "HMAC-SHA256",
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.success || !data?.result?.access_token) {
    throw new Error(
      `Tuya auth failed: ${data?.msg || `HTTP ${res.status}`} (code ${data?.code ?? "?"})`
    );
  }

  cachedToken = data.result.access_token;
  const ttlSec = Number(data.result.expire_time || 7200);
  cachedTokenExpiresAt = Date.now() + ttlSec * 1000;
  return cachedToken;
}

export async function tuyaRequest(method, pathWithQuery, body = null, attempt = 1) {
  const cfg = getTuyaConfig();
  const accessToken = await fetchTuyaAccessToken(attempt > 1);
  const canonicalPath = canonicalizeTuyaPath(pathWithQuery);
  const bodyStr = body !== null && body !== undefined ? JSON.stringify(body) : "";
  const t = String(Date.now());

  const sign = computeTuyaSignature({
    accessId: cfg.accessId,
    accessSecret: cfg.accessSecret,
    accessToken,
    timestamp: t,
    method,
    pathWithQuery: canonicalPath,
    bodyStr,
  });

  const res = await fetch(`${cfg.baseUrl}${canonicalPath}`, {
    method: method.toUpperCase(),
    headers: {
      client_id: cfg.accessId,
      access_token: accessToken,
      sign,
      t,
      sign_method: "HMAC-SHA256",
      ...(bodyStr ? { "Content-Type": "application/json" } : {}),
    },
    ...(bodyStr ? { body: bodyStr } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });

  const data = await res.json().catch(() => ({}));
  // Token expired (1010) -> refresh once and retry
  if (data?.code === 1010 && attempt === 1) {
    resetTuyaTokenCache();
    return tuyaRequest(method, pathWithQuery, body, 2);
  }

  if (!res.ok || data?.success === false) {
    throw new Error(
      `Tuya API ${method} ${canonicalPath} failed: ${data?.msg || `HTTP ${res.status}`} (code ${data?.code ?? "?"})`
    );
  }

  return data.result;
}

export function loadSavedTuyaState() {
  if (!fs.existsSync(TUYA_CACHE_FILE)) {
    return { homes: [], scenes: [], devices: [], remotes: [], syncedAt: null };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(TUYA_CACHE_FILE, "utf8"));
    return {
      homes: Array.isArray(parsed?.homes) ? parsed.homes : [],
      scenes: Array.isArray(parsed?.scenes) ? parsed.scenes : [],
      devices: Array.isArray(parsed?.devices) ? parsed.devices : [],
      remotes: Array.isArray(parsed?.remotes) ? parsed.remotes : [],
      syncedAt: parsed?.syncedAt || null,
    };
  } catch {
    return { homes: [], scenes: [], devices: [], remotes: [], syncedAt: null };
  }
}

function saveTuyaState(state) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeJsonAtomic(TUYA_CACHE_FILE, state);
}

/**
 * Syncs Tuya homes, Tap-to-Run scenes, devices, and IR/RF virtual remotes + keys
 * into data/tuya-devices.json.
 */
export async function syncTuyaDevices() {
  if (!isTuyaConfigured()) {
    return {
      ok: false,
      error: "Tuya לא מוגדר ב-.env (נדרשים TUYA_ACCESS_ID, TUYA_ACCESS_SECRET, TUYA_UID).",
    };
  }

  const cfg = getTuyaConfig();
  let uid = cfg.uid;

  // If TUYA_UID wasn't set, try discovering devices via /v1.0/iot-01/associated-users/devices
  let rawDevices = [];
  if (uid) {
    const devRes = await tuyaRequest("GET", `/v1.0/users/${encodeURIComponent(uid)}/devices`);
    rawDevices = Array.isArray(devRes) ? devRes : [];
  } else {
    const devRes = await tuyaRequest("GET", "/v1.0/iot-01/associated-users/devices?last_row_key=&size=50");
    rawDevices = Array.isArray(devRes?.devices) ? devRes.devices : [];
    if (rawDevices[0]?.uid) {
      uid = rawDevices[0].uid;
    }
  }

  const devices = rawDevices.map((d) => ({
    id: String(d.id || ""),
    name: String(d.name || d.id || "").trim(),
    category: String(d.category || ""),
    productName: String(d.product_name || ""),
    online: Boolean(d.online),
    sub: Boolean(d.sub),
    status: Array.isArray(d.status) ? d.status : [],
  }));

  // Fetch homes & Tap-to-Run scenes
  const homes = [];
  const scenes = [];
  const warnings = [];

  if (uid) {
    try {
      const homeList = await tuyaRequest(
        "GET",
        `/v1.0/users/${encodeURIComponent(uid)}/homes`
      );
      for (const h of Array.isArray(homeList) ? homeList : []) {
        const homeId = String(h.home_id || "");
        if (!homeId) continue;
        homes.push({ id: homeId, name: String(h.name || "Home") });
        try {
          // Prefer Tuya v2.0 Scene Rule API (included in IoT Core)
          const v2Res = await tuyaRequest(
            "GET",
            `/v2.0/cloud/scene/rule?space_id=${encodeURIComponent(homeId)}`
          );
          const v2List = Array.isArray(v2Res?.list) ? v2Res.list : [];
          for (const s of v2List) {
            if (s.type && s.type !== "scene") continue; // only manual Tap-to-Run scenes
            scenes.push({
              sceneId: String(s.id || s.scene_id || ""),
              homeId,
              homeName: String(h.name || "Home"),
              name: String(s.name || "").trim(),
              enabled: s.status ? s.status === "enable" : s.enabled !== false,
              apiVersion: "v2",
            });
          }
        } catch (v2Err) {
          // Fallback to legacy v1.0 scenes endpoint
          try {
            const sceneList = await tuyaRequest(
              "GET",
              `/v1.0/homes/${encodeURIComponent(homeId)}/scenes`
            );
            for (const s of Array.isArray(sceneList) ? sceneList : []) {
              scenes.push({
                sceneId: String(s.scene_id || ""),
                homeId,
                homeName: String(h.name || "Home"),
                name: String(s.name || "").trim(),
                enabled: s.enabled !== false,
                apiVersion: "v1",
              });
            }
          } catch (v1Err) {
            warnings.push(`scenes(${homeId}): ${v2Err.message}`);
          }
        }
      }
    } catch (err) {
      warnings.push(`homes: ${err.message}`);
    }
  }

  // Fetch IR/RF virtual remotes & their button keys for any IR/RF blaster hubs
  const remotes = [];
  const irCandidates = devices.filter(
    (d) =>
      !d.sub &&
      (/^(wnykq|infrared|hwkt|qt)/i.test(d.category) ||
        /ir|remote|blaster|rf|שלט/i.test(`${d.name} ${d.productName}`))
  );

  for (const hub of irCandidates) {
    try {
      const remoteList = await tuyaRequest(
        "GET",
        `/v2.0/infrareds/${encodeURIComponent(hub.id)}/remotes`
      );
      for (const r of Array.isArray(remoteList) ? remoteList : []) {
        const remoteId = String(r.remote_id || "");
        if (!remoteId) continue;
        let keys = [];
        try {
          const keyRes = await tuyaRequest(
            "GET",
            `/v2.0/infrareds/${encodeURIComponent(hub.id)}/remotes/${encodeURIComponent(remoteId)}/keys`
          );
          const keyList = Array.isArray(keyRes?.key_list)
            ? keyRes.key_list
            : Array.isArray(keyRes)
              ? keyRes
              : [];
          keys = keyList.map((k) => ({
            keyId: k.key_id ?? null,
            key: String(k.key || ""),
            keyName: String(k.key_name || k.key || "").trim(),
            standardKey: Boolean(k.standard_key),
          }));
        } catch (err) {
          warnings.push(`keys(${remoteId}): ${err.message}`);
        }

        remotes.push({
          infraredId: hub.id,
          hubName: hub.name,
          remoteId,
          name: String(r.remote_name || remoteId).trim(),
          categoryId: r.category_id ?? null,
          brandId: r.brand_id ?? null,
          remoteIndex: r.remote_index ?? null,
          diy: Boolean(r.diy),
          keys,
        });
      }
    } catch (err) {
      warnings.push(`remotes(${hub.name}): ${err.message}`);
    }
  }

  const state = {
    uid: uid || "",
    homes,
    scenes,
    devices,
    remotes,
    syncedAt: new Date().toISOString(),
  };
  saveTuyaState(state);

  return {
    ok: true,
    homesCount: homes.length,
    scenesCount: scenes.length,
    devicesCount: devices.length,
    remotesCount: remotes.length,
    scenes,
    remotes: remotes.map((r) => ({
      remoteId: r.remoteId,
      name: r.name,
      hubName: r.hubName,
      diy: r.diy,
      keys: r.keys.map((k) => k.keyName),
    })),
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name,
      category: d.category,
      online: d.online,
    })),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

function norm(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/["'״׳\-_]/g, " ")
    .replace(/\s+/g, " ");
}

async function ensureTuyaLoaded() {
  let state = loadSavedTuyaState();
  if (!state.syncedAt && isTuyaConfigured()) {
    await syncTuyaDevices();
    state = loadSavedTuyaState();
  }
  return state;
}

async function triggerMatchedSceneOnce(matched) {
  if (matched.apiVersion === "v1") {
    await tuyaRequest(
      "POST",
      `/v1.0/homes/${encodeURIComponent(matched.homeId)}/scenes/${encodeURIComponent(
        matched.sceneId
      )}/trigger`
    );
  } else {
    await tuyaRequest(
      "POST",
      `/v2.0/cloud/scene/rule/${encodeURIComponent(matched.sceneId)}/actions/trigger`
    );
  }
}

/**
 * Dedicated fireplace ignition sequence: fires attempt #1 immediately, then
 * schedules remaining attempts spaced by `intervalSec` (default: 2 attempts, 45s apart).
 * All pending follow-ups are automatically cancelled if the fireplace is turned off.
 */
export async function igniteFireplace({
  attempts = DEFAULT_FIREPLACE_ATTEMPTS,
  intervalSec = null,
} = {}) {
  if (!isTuyaConfigured()) {
    return { ok: false, error: "Tuya לא מוגדר ב-.env." };
  }
  const state = await ensureTuyaLoaded();
  const matched = state.scenes.find((s) => isFireplaceTurnOnScene(s.name));
  if (!matched) {
    return {
      ok: false,
      error: "לא נמצא תרחיש 'Turn on fireplace' ב-Tuya.",
      availableScenes: state.scenes.map((s) => ({
        sceneId: s.sceneId,
        name: s.name,
      })),
    };
  }

  const safeAttempts = Math.min(
    5,
    Math.max(1, Math.round(Number(attempts) || DEFAULT_FIREPLACE_ATTEMPTS))
  );
  const safeInterval =
    intervalSec !== null && intervalSec !== undefined && Number(intervalSec) >= 0
      ? Math.min(180, Math.round(Number(intervalSec)))
      : getFireplaceIntervalSec();

  cancelPendingFireplaceIgnition();

  // Attempt #1 immediately
  await triggerMatchedSceneOnce(matched);

  const offsetsSec = buildFollowUpOffsetsSec(safeAttempts, safeInterval);
  const timers = [];

  offsetsSec.forEach((delaySec, idx) => {
    const attemptNum = idx + 2;
    const timer = setTimeout(async () => {
      const current = pendingFollowUpTimers.get("fireplace_on") || [];
      const remaining = current.filter((t) => t !== timer);
      if (remaining.length > 0) {
        pendingFollowUpTimers.set("fireplace_on", remaining);
      } else {
        pendingFollowUpTimers.delete("fireplace_on");
      }

      try {
        await triggerMatchedSceneOnce(matched);
        console.log(
          `Fireplace ignition attempt ${attemptNum}/${safeAttempts} sent (+${delaySec}s).`
        );
      } catch (err) {
        console.error(
          `Fireplace ignition attempt ${attemptNum}/${safeAttempts} failed:`,
          err.message
        );
      }
    }, delaySec * 1000);

    if (typeof timer.unref === "function") {
      timer.unref();
    }
    timers.push(timer);
  });

  if (timers.length > 0) {
    pendingFollowUpTimers.set("fireplace_on", timers);
  }

  return {
    ok: true,
    triggered: matched.name,
    sceneId: matched.sceneId,
    homeName: matched.homeName,
    attempts: safeAttempts,
    intervalSec: safeInterval,
    scheduledFollowUpOffsetsSec: offsetsSec,
    note:
      offsetsSec.length > 0
        ? `Sent attempt 1/${safeAttempts} now; scheduled ${offsetsSec.length} follow-up ignition pulse(s) at +${offsetsSec.join("s, +")}s (auto-cancelled if turned off).`
        : "Sent single ignition pulse.",
  };
}

/**
 * Triggers a Tuya Tap-to-Run Scene by scene_id or fuzzy name match.
 * Supports optional repeat `times` (1-5) for step controls like temperature/fan speed.
 */
export async function triggerTuyaScene(
  sceneQuery,
  { times = null, intervalSec = null } = {}
) {
  if (!isTuyaConfigured()) {
    return { ok: false, error: "Tuya לא מוגדר ב-.env." };
  }
  const state = await ensureTuyaLoaded();
  const q = norm(sceneQuery);

  const matched =
    state.scenes.find((s) => s.sceneId === String(sceneQuery).trim()) ||
    state.scenes.find((s) => norm(s.name) === q) ||
    state.scenes.find((s) => norm(s.name).includes(q) || q.includes(norm(s.name)));

  if (!matched) {
    return {
      ok: false,
      error: `לא נמצא תרחיש Tuya מתאים ל-"${sceneQuery}".`,
      availableScenes: state.scenes.map((s) => ({
        sceneId: s.sceneId,
        name: s.name,
      })),
    };
  }

  // Fireplace Turn-On always uses the configurable spaced ignition sequence (default 2x, 45s apart)
  if (isFireplaceTurnOnScene(matched.name)) {
    return await igniteFireplace({
      attempts: times !== null && Number(times) > 0 ? Number(times) : DEFAULT_FIREPLACE_ATTEMPTS,
      intervalSec,
    });
  }

  const repeat = Math.min(5, Math.max(1, Math.round(Number(times) || 1)));
  for (let i = 0; i < repeat; i++) {
    await triggerMatchedSceneOnce(matched);
    if (i + 1 < repeat) {
      await new Promise((r) => setTimeout(r, 650));
    }
  }

  // Safety: turning off the fireplace cancels any pending follow-up ignition timers
  if (isFireplaceTurnOffScene(matched.name)) {
    const cancelledPendingAttempts = cancelPendingFireplaceIgnition();
    return {
      ok: true,
      triggered: matched.name,
      sceneId: matched.sceneId,
      times: repeat,
      homeName: matched.homeName,
      ...(cancelledPendingAttempts > 0 ? { cancelledPendingAttempts } : {}),
    };
  }

  return {
    ok: true,
    triggered: matched.name,
    sceneId: matched.sceneId,
    times: repeat,
    homeName: matched.homeName,
  };
}

/**
 * Sends a button command to a Tuya IR/RF virtual remote (supports both standard
 * remotes and DIY/learned remotes).
 */
export async function sendTuyaRemoteCommand({ remoteQuery, keyQuery }) {
  if (!isTuyaConfigured()) {
    return { ok: false, error: "Tuya לא מוגדר ב-.env." };
  }
  const state = await ensureTuyaLoaded();
  const rq = norm(remoteQuery);
  const kq = norm(keyQuery);

  const remote =
    state.remotes.find((r) => r.remoteId === String(remoteQuery).trim()) ||
    state.remotes.find((r) => norm(r.name) === rq) ||
    state.remotes.find((r) => norm(r.name).includes(rq) || rq.includes(norm(r.name)));

  if (!remote) {
    return {
      ok: false,
      error: `לא נמצא שלט Tuya מתאים ל-"${remoteQuery}".`,
      availableRemotes: state.remotes.map((r) => ({
        remoteId: r.remoteId,
        name: r.name,
        keys: r.keys.map((k) => k.keyName),
      })),
    };
  }

  const keyObj =
    remote.keys.find((k) => String(k.keyId) === String(keyQuery).trim()) ||
    remote.keys.find((k) => norm(k.keyName) === kq || norm(k.key) === kq) ||
    remote.keys.find(
      (k) => norm(k.keyName).includes(kq) || norm(k.key).includes(kq)
    );

  if (!keyObj) {
    return {
      ok: false,
      error: `לא נמצא כפתור "${keyQuery}" בשלט "${remote.name}".`,
      availableKeys: remote.keys.map((k) => ({
        keyId: k.keyId,
        keyName: k.keyName,
        key: k.key,
      })),
    };
  }

  const basePath = `/v2.0/infrareds/${encodeURIComponent(
    remote.infraredId
  )}/remotes/${encodeURIComponent(remote.remoteId)}`;

  // Standard IR command endpoint; fallback to raw/command for DIY/RF keys
  try {
    const body = {
      ...(remote.categoryId !== null ? { category_id: remote.categoryId } : {}),
      ...(remote.remoteIndex !== null ? { remote_index: remote.remoteIndex } : {}),
      ...(keyObj.keyId !== null ? { key_id: keyObj.keyId } : {}),
      ...(keyObj.key ? { key: keyObj.key } : {}),
    };
    await tuyaRequest("POST", `${basePath}/raw/command`, body);
  } catch (err) {
    const fallbackBody = {
      ...(keyObj.keyId !== null ? { key_id: keyObj.keyId } : {}),
      ...(keyObj.key ? { key: keyObj.key } : {}),
      ...(remote.categoryId !== null ? { category_id: remote.categoryId } : {}),
      ...(remote.remoteIndex !== null ? { remote_index: remote.remoteIndex } : {}),
    };
    await tuyaRequest("POST", `${basePath}/command`, fallbackBody).catch(() => {
      throw err;
    });
  }

  return {
    ok: true,
    remoteName: remote.name,
    keyName: keyObj.keyName || keyObj.key,
    remoteId: remote.remoteId,
  };
}

/**
 * Sends standard commands to a regular Tuya device (switch/plug/fan/light).
 */
export async function sendTuyaDeviceCommand({ deviceQuery, commands }) {
  if (!isTuyaConfigured()) {
    return { ok: false, error: "Tuya לא מוגדר ב-.env." };
  }
  const state = await ensureTuyaLoaded();
  const dq = norm(deviceQuery);

  const dev =
    state.devices.find((d) => d.id === String(deviceQuery).trim()) ||
    state.devices.find((d) => norm(d.name) === dq) ||
    state.devices.find((d) => norm(d.name).includes(dq));

  if (!dev) {
    return {
      ok: false,
      error: `לא נמצא מכשיר Tuya מתאים ל-"${deviceQuery}".`,
      availableDevices: state.devices.map((d) => ({
        id: d.id,
        name: d.name,
        category: d.category,
      })),
    };
  }

  await tuyaRequest(
    "POST",
    `/v1.0/iot-03/devices/${encodeURIComponent(dev.id)}/commands`,
    { commands }
  );

  return {
    ok: true,
    deviceName: dev.name,
    deviceId: dev.id,
    commands,
  };
}

export function formatTuyaSummaryMarkdown(state) {
  const scenes = state?.scenes || [];
  const remotes = state?.remotes || [];
  if (scenes.length === 0 && remotes.length === 0) return "";

  const lines = ["", "> **📡 Tuya (שלטים ותרחישים)**"];
  for (const r of remotes) {
    const btns = r.keys.map((k) => k.keyName).filter(Boolean).slice(0, 8).join(", ");
    lines.push(`> • 🎮 **${r.name}**${btns ? ` — כפתורים: \`${btns}\`` : ""}`);
  }
  for (const s of scenes) {
    lines.push(`> • ⚡ **${s.name}** *(תרחיש)*`);
  }
  return lines.join("\n");
}
