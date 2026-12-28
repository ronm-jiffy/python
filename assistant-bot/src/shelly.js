import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./storage.js";

const DATA_DIR = path.resolve("data");
const SHELLY_DEVICES_FILE = path.join(DATA_DIR, "shelly-devices.json");

const PROBE_TIMEOUT_MS = 1800;
const RPC_TIMEOUT_MS = 4000;
const CLOUD_TIMEOUT_MS = 12000;

export function getShellyIpRangeConfig() {
  return (process.env.SHELLY_IP_RANGE || "10.0.0.100-130").trim();
}

export function isShellyCloudConfigured() {
  return Boolean(
    (process.env.SHELLY_CLOUD_SERVER || "").trim() &&
      (process.env.SHELLY_CLOUD_AUTH_KEY || "").trim()
  );
}

/**
 * Expands range specs like "10.0.0.100-130, 10.0.0.150" into an array of IPv4 strings.
 */
export function expandIpRange(rangeSpec) {
  const clean = String(rangeSpec || "").trim();
  if (!clean) return [];

  const ips = [];
  const seen = new Set();

  for (const part of clean.split(",")) {
    const token = part.trim();
    if (!token) continue;

    const rangeMatch = token.match(
      /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.(\d{1,3})-(\d{1,3})$/
    );
    if (rangeMatch) {
      const prefix = rangeMatch[1];
      const start = Math.max(1, Math.min(254, Number(rangeMatch[2])));
      const end = Math.max(start, Math.min(254, Number(rangeMatch[3])));
      for (let i = start; i <= end; i++) {
        const ip = `${prefix}.${i}`;
        if (!seen.has(ip)) {
          seen.add(ip);
          ips.push(ip);
        }
      }
      continue;
    }

    if (/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(token) && !seen.has(token)) {
      seen.add(token);
      ips.push(token);
    }
  }

  return ips;
}

export function normalizeMac(raw) {
  const clean = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^0-9A-F]/g, "");
  // Shelly device IDs look like "shellyplus2pm-c049ef87bad0" -> last 12 hex chars are MAC
  if (clean.length >= 12) {
    return clean.slice(-12);
  }
  return clean;
}

export function parseDigestChallenge(headerValue) {
  if (!headerValue || !/^Digest\s+/i.test(headerValue)) return null;
  const params = {};
  const regex = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]+))/g;
  let match;
  while ((match = regex.exec(headerValue)) !== null) {
    params[match[1].toLowerCase()] =
      match[2] !== undefined ? match[2] : match[3];
  }
  return params;
}

function hashDigest(algorithm, value) {
  const algo = /md5/i.test(String(algorithm || "")) ? "md5" : "sha256";
  return crypto.createHash(algo).update(value).digest("hex");
}

export function buildDigestAuthHeader({
  username,
  password,
  challenge,
  httpMethod = "POST",
  uri = "/rpc",
  useDummyHa2 = false,
}) {
  const realm = challenge.realm || "";
  const nonce = challenge.nonce || "";
  const algorithm = challenge.algorithm || "SHA-256";
  const qop = (challenge.qop || "auth").split(",")[0].trim();
  const nc = "00000001";
  const cnonce = crypto.randomBytes(8).toString("hex");

  const ha1 = hashDigest(algorithm, `${username}:${realm}:${password}`);
  const ha2Input = useDummyHa2 ? "dummy_method:dummy_uri" : `${httpMethod}:${uri}`;
  const ha2 = hashDigest(algorithm, ha2Input);
  const response = hashDigest(
    algorithm,
    `${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`
  );

  return (
    `Digest username="${username}", realm="${realm}", nonce="${nonce}", ` +
    `uri="${uri}", algorithm=${algorithm}, qop=${qop}, nc=${nc}, cnonce="${cnonce}", response="${response}"`
  );
}

/**
 * Executes a Shelly Gen2/Gen3/Gen4 JSON-RPC call over local HTTP with automatic
 * SHA-256 Digest Auth handling when the device has HTTP auth enabled.
 */
export async function shellyRpc(ip, method, params = {}) {
  const url = `http://${ip}/rpc`;
  const payload = JSON.stringify({
    id: 1,
    method,
    ...(params && Object.keys(params).length > 0 ? { params } : {}),
  });

  const doPost = async (authHeader = null) =>
    fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authHeader ? { Authorization: authHeader } : {}),
      },
      body: payload,
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });

  let res = await doPost();

  if (res.status === 401) {
    const password = process.env.SHELLY_AUTH_PASSWORD || "";
    const username = (process.env.SHELLY_AUTH_USER || "admin").trim() || "admin";
    if (!password) {
      throw new Error(
        `Device ${ip} requires HTTP authentication (set SHELLY_AUTH_PASSWORD in .env).`
      );
    }

    const wwwAuth = res.headers.get("www-authenticate") || "";
    const challenge = parseDigestChallenge(wwwAuth);
    if (!challenge?.nonce) {
      throw new Error(`Device ${ip} returned 401 without a valid Digest challenge.`);
    }

    // Try standard RFC 7616 HA2 first ("POST:/rpc"), then Shelly's dummy HA2 fallback
    let authHeader = buildDigestAuthHeader({
      username,
      password,
      challenge,
      httpMethod: "POST",
      uri: "/rpc",
      useDummyHa2: false,
    });
    res = await doPost(authHeader);

    if (res.status === 401) {
      const retryChallenge =
        parseDigestChallenge(res.headers.get("www-authenticate") || "") ||
        challenge;
      authHeader = buildDigestAuthHeader({
        username,
        password,
        challenge: retryChallenge,
        httpMethod: "POST",
        uri: "/rpc",
        useDummyHa2: true,
      });
      res = await doPost(authHeader);
    }

    if (res.status === 401) {
      throw new Error(
        `Authentication failed on Shelly ${ip} (check SHELLY_AUTH_PASSWORD in .env).`
      );
    }
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(
      `Shelly ${ip} RPC ${method} failed (HTTP ${res.status}): ${data?.message || ""}`
    );
  }
  if (data?.error) {
    throw new Error(
      `Shelly ${ip} RPC ${method} error: ${data.error.message || JSON.stringify(data.error)}`
    );
  }
  return data.result ?? data;
}

export function loadSavedShellyDevices() {
  if (!fs.existsSync(SHELLY_DEVICES_FILE)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(SHELLY_DEVICES_FILE, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    console.error("Failed to load shelly-devices.json:", err.message);
    return [];
  }
}

function saveShellyDevices(devices) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeJsonAtomic(SHELLY_DEVICES_FILE, devices);
}

/**
 * Fetches device names and room names from Shelly Cloud (read-only metadata sync).
 * All actual control and status checks still run 100% locally over LAN.
 */
export async function fetchShellyCloudMetadata() {
  const rawServer = (process.env.SHELLY_CLOUD_SERVER || "").trim().replace(/\/+$/, "");
  const authKey = (process.env.SHELLY_CLOUD_AUTH_KEY || "").trim();
  if (!rawServer || !authKey) {
    return { ok: false, reason: "NOT_CONFIGURED", byMac: new Map(), rooms: new Map() };
  }

  const server = /^https?:\/\//i.test(rawServer) ? rawServer : `https://${rawServer}`;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const cloudPost = async (endpoint, attempt = 1) => {
    const form = new URLSearchParams({ auth_key: authKey });
    const res = await fetch(`${server}${endpoint}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      signal: AbortSignal.timeout(CLOUD_TIMEOUT_MS),
    });
    const json = await res.json().catch(() => ({}));
    const isRateLimited =
      res.status === 429 || Boolean(json?.errors?.max_req);
    if (isRateLimited && attempt < 3) {
      await sleep(1600 * attempt);
      return cloudPost(endpoint, attempt + 1);
    }
    if (!res.ok || json?.isok === false) {
      throw new Error(
        `Shelly Cloud ${endpoint} failed: ${json?.errors ? JSON.stringify(json.errors) : `HTTP ${res.status}`}`
      );
    }
    return json;
  };

  // Fetch room list (best effort), then pace 1.3s to respect Shelly Cloud's 1 req/sec limit
  const roomsMap = new Map();
  try {
    const roomsRes = await cloudPost("/interface/room/list");
    const roomsObj = roomsRes?.data?.rooms || roomsRes?.rooms || {};
    for (const [roomId, roomData] of Object.entries(roomsObj)) {
      const roomName = String(roomData?.name || "").trim();
      if (roomName) {
        roomsMap.set(String(roomId), roomName);
      }
    }
  } catch (err) {
    console.warn("Shelly Cloud room list fetch skipped:", err.message);
  }

  await sleep(1300);
  const devRes = await cloudPost("/interface/device/list");
  const devicesObj = devRes?.data?.devices || devRes?.devices || {};

  // Map by normalized 12-hex MAC -> { name, room, channels: { [idx]: name } }
  const byMac = new Map();
  for (const [rawKey, item] of Object.entries(devicesObj)) {
    if (!item || typeof item !== "object") continue;

    // Multi-channel devices in Shelly Cloud often have keys like "<mac>_0", "<mac>_1"
    const keyParts = String(rawKey).split("_");
    const baseKey = keyParts[0];
    const mac = normalizeMac(item.mac || item.id || baseKey);
    if (!mac) continue;

    const channelIdx =
      item.channel !== undefined
        ? Number(item.channel)
        : keyParts.length > 1 && /^\d+$/.test(keyParts[1])
          ? Number(keyParts[1])
          : 0;

    const name = String(item.name || "").trim();
    const roomId = item.room_id !== undefined ? String(item.room_id) : "";
    const room =
      roomsMap.get(roomId) ||
      String(item.room_name || "").trim() ||
      "";

    if (!byMac.has(mac)) {
      byMac.set(mac, { name: "", room: "", channels: {} });
    }
    const entry = byMac.get(mac);
    if (name) {
      entry.channels[channelIdx] = name;
      if (channelIdx === 0 || !entry.name) {
        entry.name = name;
      }
    }
    if (room && !entry.room) {
      entry.room = room;
    }
  }

  return {
    ok: true,
    cloudDevicesCount: Object.keys(devicesObj).length,
    roomsCount: roomsMap.size,
    byMac,
    rooms: roomsMap,
  };
}

function extractChannelsFromConfig(cfg, fallbackProfile = "") {
  const channels = [];
  if (!cfg || typeof cfg !== "object") {
    if (fallbackProfile === "cover") {
      return [{ index: 0, type: "cover", name: "", isPulse: false, autoOffDelay: null }];
    }
    return [{ index: 0, type: "switch", name: "", isPulse: false, autoOffDelay: null }];
  }

  for (const [key, val] of Object.entries(cfg)) {
    const m = key.match(/^(switch|cover|light|rgbw):(\d+)$/);
    if (!m || !val || typeof val !== "object") continue;
    const type = m[1];
    const index = Number(m[2]);
    const autoOffDelay =
      val.auto_off && Number.isFinite(Number(val.auto_off_delay))
        ? Number(val.auto_off_delay)
        : null;
    channels.push({
      index,
      type,
      name: String(val.name || "").trim(),
      isPulse: Boolean(type === "switch" && autoOffDelay !== null && autoOffDelay <= 3),
      autoOffDelay,
    });
  }

  channels.sort((a, b) => a.index - b.index);
  return channels;
}

/**
 * Discovers all Shelly devices across SHELLY_IP_RANGE over LAN, inspects their
 * capabilities/channels, optionally merges friendly names & rooms from Shelly Cloud,
 * and preserves any custom user renames in data/shelly-devices.json.
 */
export async function discoverShellyDevices({ syncCloud = true } = {}) {
  const ips = expandIpRange(getShellyIpRangeConfig());
  const existing = loadSavedShellyDevices();
  const existingByMac = new Map(existing.map((d) => [d.mac, d]));

  // Start Cloud metadata sync in parallel with LAN probe
  const cloudPromise = syncCloud
    ? fetchShellyCloudMetadata().catch((err) => ({
        ok: false,
        error: err.message,
        byMac: new Map(),
      }))
    : Promise.resolve({ ok: false, reason: "SKIPPED", byMac: new Map() });

  const probed = await Promise.all(
    ips.map(async (ip) => {
      try {
        const res = await fetch(`http://${ip}/shelly`, {
          signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        });
        if (!res.ok) return null;
        const info = await res.json();
        const id = String(info.id || info.mac || ip);
        const mac = normalizeMac(info.mac || info.id || "");
        const gen = Number(info.gen || 1);
        const auth = Boolean(info.auth_en ?? info.auth);

        let cfg = null;
        let configError = null;
        if (gen >= 2) {
          try {
            cfg = await shellyRpc(ip, "Shelly.GetConfig");
          } catch (err) {
            configError = err.message;
          }
        }

        const channels = extractChannelsFromConfig(cfg, info.profile || "");
        const localDevName = String(
          cfg?.sys?.device?.name || info.name || ""
        ).trim();

        return {
          ip,
          id,
          mac,
          gen,
          model: String(info.model || info.type || ""),
          profile: String(info.profile || info.mode || channels[0]?.type || "switch"),
          auth,
          localDevName,
          channels,
          configError,
        };
      } catch {
        return null;
      }
    })
  );

  const cloud = await cloudPromise;
  const foundDevices = probed.filter(Boolean);
  const merged = [];

  for (const d of foundDevices) {
    const prev = existingByMac.get(d.mac) || null;
    const cloudEntry = cloud.byMac?.get(d.mac) || null;

    const channels = d.channels.map((ch) => {
      const prevCh = prev?.channels?.find(
        (p) => p.type === ch.type && p.index === ch.index
      );
      const cloudChName = cloudEntry?.channels?.[ch.index] || "";
      return {
        ...ch,
        name: prevCh?.customName || cloudChName || ch.name || "",
        customName: prevCh?.customName || "",
        isPulse:
          prevCh?.customIsPulse !== undefined ? prevCh.customIsPulse : ch.isPulse,
        ...(prevCh?.customIsPulse !== undefined
          ? { customIsPulse: prevCh.customIsPulse }
          : {}),
      };
    });

    const resolvedName =
      prev?.customName ||
      cloudEntry?.name ||
      d.localDevName ||
      channels.find((c) => c.name)?.name ||
      d.id;

    const resolvedRoom = prev?.customRoom || cloudEntry?.room || "";

    merged.push({
      mac: d.mac,
      id: d.id,
      ip: d.ip,
      gen: d.gen,
      model: d.model,
      profile: d.profile,
      auth: d.auth,
      name: resolvedName,
      room: resolvedRoom,
      customName: prev?.customName || "",
      customRoom: prev?.customRoom || "",
      channels,
      ...(d.configError ? { configError: d.configError } : {}),
      lastSeenAt: new Date().toISOString(),
    });
  }

  merged.sort((a, b) => {
    const aOct = Number(a.ip.split(".")[3] || 0);
    const bOct = Number(b.ip.split(".")[3] || 0);
    return aOct - bOct;
  });

  saveShellyDevices(merged);

  return {
    ok: true,
    ipRange: getShellyIpRangeConfig(),
    foundCount: merged.length,
    cloudSynced: Boolean(cloud.ok),
    cloudError: cloud.error || null,
    devices: merged.map(summarizeDevice),
  };
}

function summarizeDevice(d) {
  return {
    ip: d.ip,
    id: d.id,
    name: d.name,
    room: d.room || "",
    profile: d.profile,
    model: d.model,
    gen: d.gen,
    auth: d.auth,
    channels: (d.channels || []).map((c) => ({
      index: c.index,
      type: c.type,
      name: c.name || "",
      isPulse: Boolean(c.isPulse),
      autoOffDelay: c.autoOffDelay ?? null,
    })),
    ...(d.configError ? { configError: d.configError } : {}),
  };
}

function normalizeSearch(str) {
  return String(str || "")
    .trim()
    .toLowerCase()
    .replace(/["'״׳\-_]/g, " ")
    .replace(/\s+/g, " ");
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  const curr = new Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

function fuzzyTokenMatchesWord(token, word) {
  if (word.includes(token) || token.includes(word)) return true;
  // Strip common Hebrew prefixes (ה, ב, ל, מ, ש, ו) before comparing
  const tClean = token.replace(/^[הבלמשו]/, "");
  const wClean = word.replace(/^[הבלמשו]/, "");
  if (tClean.length >= 2 && wClean.includes(tClean)) return true;
  if (tClean.length >= 3 && wClean.length >= 3) {
    const maxDist = tClean.length >= 6 ? 2 : 1;
    if (levenshtein(tClean, wClean) <= maxDist) return true;
  }
  return false;
}

export function matchShellyDevices(devices, query) {
  const q = normalizeSearch(query);
  if (!q) return devices;

  // Direct IP or exact name match takes highest priority
  const exact = devices.filter(
    (d) =>
      d.ip === query.trim() ||
      normalizeSearch(d.name) === q ||
      normalizeSearch(`${d.room} ${d.name}`) === q
  );
  if (exact.length > 0) return exact;

  // Hebrew category shortcuts
  const wantCovers = /תריס|תריסים|cover|shutter|blind/.test(q);
  const wantLights = /אור|אורות|תאורה|מנורה|לד|light|led|switch/.test(q);
  const terms = q.split(" ").filter((t) => t.length >= 2);

  const nonCategoryTerms = terms.filter(
    (t) =>
      !/^(כל|את|של|ה|הכל|all|the|ה?תריס|ה?תריסים|ה?אור|ה?אורות|ה?מנורה|ה?מנורות|ה?תאורה|covers?|shutters?|blinds?|lights?)$/.test(
        t
      )
  );

  const deviceHaystack = (d) =>
    normalizeSearch(
      [
        d.ip,
        d.id,
        d.name,
        d.room,
        d.profile,
        ...(d.channels || []).map((c) => `${c.type} ${c.name}`),
      ].join(" ")
    );

  // Pass 1: exact substring / category matching
  const directMatches = devices.filter((d) => {
    const haystack = deviceHaystack(d);
    if (haystack.includes(q)) return true;

    if (terms.length > 0) {
      if (wantCovers && d.profile === "cover") {
        if (nonCategoryTerms.length === 0) return true;
        return nonCategoryTerms.every((t) => haystack.includes(t));
      }
      if (wantLights && d.profile !== "cover") {
        if (nonCategoryTerms.length === 0) return true;
        return nonCategoryTerms.every((t) => haystack.includes(t));
      }
      return terms.every((t) => haystack.includes(t));
    }
    return false;
  });

  if (directMatches.length > 0) return directMatches;

  // Pass 2: typo-tolerant fuzzy token matching (Levenshtein distance 1-2)
  const searchTerms = nonCategoryTerms.length > 0 ? nonCategoryTerms : terms;
  if (searchTerms.length === 0) return [];

  return devices.filter((d) => {
    if (wantCovers && d.profile !== "cover") return false;
    if (wantLights && d.profile === "cover") return false;
    const words = deviceHaystack(d).split(" ").filter(Boolean);
    return searchTerms.every((term) =>
      words.some((w) => fuzzyTokenMatchesWord(term, w))
    );
  });
}

async function ensureDevicesLoaded() {
  let devices = loadSavedShellyDevices();
  if (devices.length === 0) {
    await discoverShellyDevices({ syncCloud: true });
    devices = loadSavedShellyDevices();
  }
  return devices;
}

export async function listShellyDevices({ query = "" } = {}) {
  const devices = await ensureDevicesLoaded();
  const matched = matchShellyDevices(devices, query);
  return {
    ok: true,
    totalDevices: devices.length,
    matchedCount: matched.length,
    devices: matched.map(summarizeDevice),
  };
}

function parseLiveStatus(device, rawStatus) {
  const states = [];
  for (const [key, val] of Object.entries(rawStatus || {})) {
    const m = key.match(/^(switch|cover|light|rgbw):(\d+)$/);
    if (!m || !val || typeof val !== "object") continue;
    const type = m[1];
    const index = Number(m[2]);
    const chMeta = device.channels?.find((c) => c.type === type && c.index === index);

    if (type === "cover") {
      states.push({
        type,
        index,
        channelName: chMeta?.name || "",
        state: val.state || "unknown",
        positionPct: val.current_pos ?? null,
        powerW: val.apower !== undefined ? Number(val.apower.toFixed(1)) : null,
      });
    } else if (type === "switch") {
      states.push({
        type,
        index,
        channelName: chMeta?.name || "",
        on: Boolean(val.output),
        isPulse: Boolean(chMeta?.isPulse),
        powerW: val.apower !== undefined ? Number(val.apower.toFixed(1)) : null,
      });
    } else {
      states.push({
        type,
        index,
        channelName: chMeta?.name || "",
        on: Boolean(val.output),
        brightness: val.brightness ?? null,
        powerW: val.apower !== undefined ? Number(val.apower.toFixed(1)) : null,
      });
    }
  }
  return states;
}

export async function getShellyLiveStatus({ query = "" } = {}) {
  const devices = await ensureDevicesLoaded();
  const targets = matchShellyDevices(devices, query);

  if (targets.length === 0) {
    return {
      ok: false,
      error: `לא נמצא התקן Shelly שמתאים ל-"${query}".`,
      availableDevices: devices.map((d) => ({
        ip: d.ip,
        name: d.name,
        room: d.room,
        profile: d.profile,
      })),
    };
  }

  const results = await Promise.all(
    targets.map(async (d) => {
      try {
        const raw = await shellyRpc(d.ip, "Shelly.GetStatus");
        return {
          ip: d.ip,
          name: d.name,
          room: d.room || "",
          profile: d.profile,
          online: true,
          states: parseLiveStatus(d, raw),
        };
      } catch (err) {
        return {
          ip: d.ip,
          name: d.name,
          room: d.room || "",
          profile: d.profile,
          online: false,
          error: err.message,
        };
      }
    })
  );

  return {
    ok: true,
    count: results.length,
    devices: results,
  };
}

async function controlSingleDevice(
  device,
  { action, channel = 0, position = null, brightness = null, timerSec = null }
) {
  const act = String(action || "").trim().toLowerCase();
  const chIdx = Number(channel || 0);
  const chMeta =
    device.channels?.find((c) => c.index === chIdx) ||
    device.channels?.[0] ||
    { index: 0, type: device.profile || "switch", isPulse: false };

  const type = chMeta.type || device.profile || "switch";

  // Cover / shutter controls
  if (type === "cover") {
    if (act === "open") {
      const res = await shellyRpc(device.ip, "Cover.Open", { id: chMeta.index });
      return { ok: true, ip: device.ip, name: device.name, room: device.room, action: "open", result: res };
    }
    if (act === "close") {
      const res = await shellyRpc(device.ip, "Cover.Close", { id: chMeta.index });
      return { ok: true, ip: device.ip, name: device.name, room: device.room, action: "close", result: res };
    }
    if (act === "stop") {
      const res = await shellyRpc(device.ip, "Cover.Stop", { id: chMeta.index });
      return { ok: true, ip: device.ip, name: device.name, room: device.room, action: "stop", result: res };
    }
    if (act === "position" || position !== null) {
      const pos = Math.max(0, Math.min(100, Math.round(Number(position))));
      const res = await shellyRpc(device.ip, "Cover.GoToPosition", {
        id: chMeta.index,
        pos,
      });
      return {
        ok: true,
        ip: device.ip,
        name: device.name,
        room: device.room,
        action: `position:${pos}%`,
        result: res,
      };
    }
    throw new Error(
      `Unsupported cover action "${act}". Use open, close, stop, or position (0-100).`
    );
  }

  // Light / RGBW controls
  if (type === "light" || type === "rgbw") {
    const rpcPrefix = type === "rgbw" ? "RGBW" : "Light";
    if (act === "toggle") {
      const res = await shellyRpc(device.ip, `${rpcPrefix}.Toggle`, { id: chMeta.index });
      return { ok: true, ip: device.ip, name: device.name, room: device.room, action: "toggle", result: res };
    }
    const params = { id: chMeta.index };
    if (act === "on" || act === "brightness") params.on = true;
    else if (act === "off") params.on = false;
    else throw new Error(`Unsupported light action "${act}". Use on, off, toggle, or brightness.`);

    if (brightness !== null && brightness !== undefined) {
      params.brightness = Math.max(0, Math.min(100, Math.round(Number(brightness))));
    }
    const res = await shellyRpc(device.ip, `${rpcPrefix}.Set`, params);
    return { ok: true, ip: device.ip, name: device.name, room: device.room, action: act, params, result: res };
  }

  // Switch / boiler momentary pushbutton (pulse) controls:
  // For pulse relays (like the Boiler), ON, OFF, TOGGLE, and PULSE all send the exact same momentary button press!
  if (
    act === "pulse" ||
    (chMeta.isPulse && (act === "on" || act === "off" || act === "toggle"))
  ) {
    const delay =
      timerSec !== null && Number(timerSec) > 0 && Number(timerSec) <= 5
        ? Number(timerSec)
        : chMeta.autoOffDelay || 0.5;
    const params = { id: chMeta.index, on: true };
    // Enforce hardware toggle_after if the device doesn't already have auto_off
    if (!chMeta.autoOffDelay) {
      params.toggle_after = delay;
    }
    const res = await shellyRpc(device.ip, "Switch.Set", params);
    return {
      ok: true,
      ip: device.ip,
      name: device.name,
      room: device.room,
      isPulse: true,
      channel: chMeta.index,
      action: `pulse (${delay}s)`,
      result: res,
    };
  }

  if (act === "toggle") {
    const res = await shellyRpc(device.ip, "Switch.Toggle", { id: chMeta.index });
    return { ok: true, ip: device.ip, name: device.name, room: device.room, isPulse: false, channel: chMeta.index, action: "toggle", result: res };
  }
  if (act === "on" || act === "off") {
    const params = { id: chMeta.index, on: act === "on" };
    if (timerSec !== null && Number(timerSec) > 0) {
      params.toggle_after = Number(timerSec);
    }
    const res = await shellyRpc(device.ip, "Switch.Set", params);
    return { ok: true, ip: device.ip, name: device.name, room: device.room, isPulse: false, channel: chMeta.index, action: act, result: res };
  }

  throw new Error(
    `Unsupported switch action "${act}". Use on, off, toggle, or pulse.`
  );
}

export async function controlShellyDevice({
  deviceQuery,
  action,
  channel = 0,
  position = null,
  brightness = null,
  timerSec = null,
  allowMultiple = false,
} = {}) {
  const devices = await ensureDevicesLoaded();
  const matched = matchShellyDevices(devices, String(deviceQuery || ""));

  if (matched.length === 0) {
    return {
      ok: false,
      error: `לא נמצא התקן Shelly מתאים ל-"${deviceQuery}".`,
      availableDevices: devices.map((d) => ({
        ip: d.ip,
        name: d.name,
        room: d.room,
        profile: d.profile,
      })),
    };
  }

  if (matched.length > 1 && !allowMultiple) {
    return {
      ok: false,
      error: `נמצאו ${matched.length} מכשירים שמתאימים ל-"${deviceQuery}". ציין שם/IP ספציפי יותר או השתמש ב-allow_multiple=true אם התכוונת לכולם.`,
      candidates: matched.map((d) => ({
        ip: d.ip,
        name: d.name,
        room: d.room,
        profile: d.profile,
      })),
    };
  }

  const results = await Promise.all(
    matched.map(async (dev) => {
      try {
        return await controlSingleDevice(dev, {
          action,
          channel,
          position,
          brightness,
          timerSec,
        });
      } catch (err) {
        return {
          ok: false,
          ip: dev.ip,
          name: dev.name,
          room: dev.room,
          error: err.message,
        };
      }
    })
  );

  return {
    ok: results.every((r) => r.ok),
    controlledCount: results.length,
    results,
  };
}

export async function renameShellyDevice({
  deviceQuery,
  newName = "",
  newRoom = "",
  isPulse = undefined,
} = {}) {
  const devices = await ensureDevicesLoaded();
  const matched = matchShellyDevices(devices, String(deviceQuery || ""));

  if (matched.length !== 1) {
    return {
      ok: false,
      error:
        matched.length === 0
          ? `לא נמצא מכשיר Shelly עבור "${deviceQuery}".`
          : `נמצאו ${matched.length} מכשירים — נא לציין IP או שם מדויק.`,
      candidates: matched.map((d) => ({ ip: d.ip, name: d.name, room: d.room })),
    };
  }

  const target = matched[0];
  if (newName.trim()) {
    target.customName = newName.trim();
    target.name = newName.trim();
  }
  if (newRoom.trim()) {
    target.customRoom = newRoom.trim();
    target.room = newRoom.trim();
  }
  if (isPulse !== undefined && Array.isArray(target.channels) && target.channels[0]) {
    target.channels[0].isPulse = Boolean(isPulse);
    target.channels[0].customIsPulse = Boolean(isPulse);
  }

  saveShellyDevices(devices);
  return { ok: true, device: summarizeDevice(target) };
}

function renderCoverBar(positionPct) {
  if (positionPct === null || positionPct === undefined) return "🪟 לא ידוע";
  const pct = Math.max(0, Math.min(100, Math.round(Number(positionPct))));
  let filled = Math.round(pct / 20);
  if (pct > 0 && filled === 0) filled = 1;
  if (pct < 100 && filled === 5) filled = 4;
  const bar = "█".repeat(filled) + "░".repeat(5 - filled);
  const label = pct === 0 ? "סגור" : pct === 100 ? "פתוח" : `${pct}%`;
  return `🪟 \`${bar}\` ${label}`;
}

export function formatHomeStatusMarkdown(statusRes) {
  if (!statusRes?.ok || !Array.isArray(statusRes.devices)) {
    return `⚠️ ${statusRes?.error || "לא נמצאו התקני Shelly."}`;
  }

  const byRoom = new Map();
  for (const d of statusRes.devices) {
    const room = d.room || "כללי";
    if (!byRoom.has(room)) byRoom.set(room, []);
    byRoom.get(room).push(d);
  }

  let lightsOn = 0;
  let coversOpen = 0;
  for (const d of statusRes.devices) {
    for (const s of d.states || []) {
      if (s.type === "cover" && (s.positionPct ?? 0) > 0) coversOpen += 1;
      if (s.type !== "cover" && s.on) lightsOn += 1;
    }
  }

  const lines = [
    `🏠 **סטטוס בית חכם** · \`${statusRes.count} מכשירים\` · 🟡 \`${lightsOn} דלוקים\` · 🪟 \`${coversOpen} תריסים פתוחים\``,
    "",
  ];

  for (const [room, list] of byRoom.entries()) {
    lines.push(`> **${room}**`);
    for (const d of list) {
      if (!d.online) {
        lines.push(`> 🔴 **${d.name}** — לא זמין`);
        continue;
      }
      // Hide unused secondary channels that have no name and are currently off
      const visibleStates = (d.states || []).filter(
        (s) => s.index === 0 || Boolean(s.channelName) || Boolean(s.on)
      );
      const stateSummary = visibleStates
        .map((s) => {
          const chPrefix =
            s.channelName && s.channelName !== d.name
              ? `${s.channelName}: `
              : visibleStates.length > 1 && s.index > 0
                ? `ערוץ ${s.index + 1}: `
                : "";
          if (s.type === "cover") {
            return `${chPrefix}${renderCoverBar(s.positionPct)}`;
          }
          if (s.type === "light" || s.type === "rgbw") {
            const dot = s.on ? "🟡" : "⚫";
            const br = s.on && s.brightness !== null ? ` (${s.brightness}%)` : "";
            return `${chPrefix}${dot} ${s.on ? "דלוק" : "כבוי"}${br}`;
          }
          if (s.isPulse) {
            return `${chPrefix}🔘 לחצן רגעי`;
          }
          const dot = s.on ? "🟡" : "⚫";
          const pwr = s.powerW !== null && s.powerW > 1 ? ` · \`${s.powerW}W\`` : "";
          return `${chPrefix}${dot} ${s.on ? "דלוק" : "כבוי"}${pwr}`;
        })
        .join(" | ");
      lines.push(`> • **${d.name}** — ${stateSummary || "מחובר"}`);
    }
    lines.push("");
  }

  return lines.join("\n").trim();
}
