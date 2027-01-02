import fs from "node:fs";
import path from "node:path";
import { callSmartMediaTool, getSmartMediaHealth } from "./smartMedia.js";

export const SPOTIFY_SCOPES = [
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing",
  "user-read-private",
];

export const DEFAULT_SPOTIFY_TV_APP_ID = "3201606009684";
const SPOTIFY_TOKEN_ENDPOINT = "https://accounts.spotify.com/api/token";
const SPOTIFY_API_BASE = "https://api.spotify.com/v1";

let cachedAccessToken = null;
let cachedAccessTokenExpiresAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getSpotifyTokenFilePath() {
  const configured = (process.env.SPOTIFY_OAUTH_TOKEN_FILE || "").trim();
  if (configured) return configured;
  const appPath = "/app/secrets/spotify-oauth-token.json";
  if (fs.existsSync(appPath)) return appPath;
  return path.resolve("secrets/spotify-oauth-token.json");
}

function readTokenFile() {
  const filePath = getSpotifyTokenFilePath();
  if (!fs.existsSync(filePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch (err) {
    console.warn("[Spotify] Failed to parse token file:", err.message);
    return null;
  }
}

export function getSpotifyCredentials() {
  const fileData = readTokenFile() || {};
  const clientId = (
    process.env.SPOTIFY_CLIENT_ID ||
    fileData.client_id ||
    ""
  ).trim();
  const clientSecret = (
    process.env.SPOTIFY_CLIENT_SECRET ||
    fileData.client_secret ||
    ""
  ).trim();
  const refreshToken = (
    process.env.SPOTIFY_REFRESH_TOKEN ||
    fileData.refresh_token ||
    ""
  ).trim();

  return {
    clientId,
    clientSecret,
    refreshToken,
    tokenFile: getSpotifyTokenFilePath(),
  };
}

export function isSpotifyConfigured() {
  const { clientId, clientSecret, refreshToken } = getSpotifyCredentials();
  return Boolean(clientId && clientSecret && refreshToken);
}

export function resetSpotifyTokenCache() {
  cachedAccessToken = null;
  cachedAccessTokenExpiresAt = 0;
}

async function getAccessToken({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedAccessToken && now < cachedAccessTokenExpiresAt - 30_000) {
    return cachedAccessToken;
  }

  const { clientId, clientSecret, refreshToken, tokenFile } = getSpotifyCredentials();
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error(
      "ספוטיפיי עדיין לא מחובר. יש להריץ את סקריפט ההגדרה החד-פעמי scripts/spotify-oauth-setup.js או להגדיר SPOTIFY_CLIENT_ID, SPOTIFY_CLIENT_SECRET ו-SPOTIFY_REFRESH_TOKEN."
    );
  }

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: refreshToken,
  });

  const res = await fetch(SPOTIFY_TOKEN_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(12000),
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    throw new Error(
      `Spotify OAuth token refresh failed (${res.status}): ${
        data.error_description || data.error || "unknown error"
      }`
    );
  }

  cachedAccessToken = data.access_token;
  cachedAccessTokenExpiresAt = Date.now() + Number(data.expires_in || 3600) * 1000;

  // Persist rotated refresh_token if Spotify issued a new one and file is writable
  if (data.refresh_token && data.refresh_token !== refreshToken) {
    try {
      const existing = readTokenFile() || {};
      const updated = {
        ...existing,
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: data.refresh_token,
        updated_at: new Date().toISOString(),
      };
      fs.writeFileSync(tokenFile, JSON.stringify(updated, null, 2), "utf8");
    } catch {
      // Ignore if mounted read-only inside Docker
    }
  }

  return cachedAccessToken;
}

async function spotifyFetch(endpoint, { method = "GET", body = null, timeoutMs = 12000 } = {}) {
  const url = endpoint.startsWith("http") ? endpoint : `${SPOTIFY_API_BASE}${endpoint}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getAccessToken({ forceRefresh: attempt > 0 });
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    const options = {
      method,
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (body !== null && body !== undefined) {
      headers["Content-Type"] = "application/json";
      options.body = typeof body === "string" ? body : JSON.stringify(body);
    }

    const res = await fetch(url, options);
    if (res.status === 401 && attempt === 0) {
      resetSpotifyTokenCache();
      continue;
    }

    if (res.status === 204) {
      return { ok: true, status: 204, data: null };
    }

    const text = await res.text().catch(() => "");
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = { raw: text };
      }
    }

    if (!res.ok) {
      const msg = data?.error?.message || data?.error || text || `HTTP ${res.status}`;
      const reason = data?.error?.reason || "";
      const err = new Error(`Spotify API ${res.status}: ${msg}`);
      err.status = res.status;
      err.reason = reason;
      throw err;
    }

    return { ok: true, status: res.status, data };
  }

  throw new Error("Spotify API authentication failed.");
}

// ---------------------------------------------------------------------------
// Samsung TV Wake + Tizen Spotify App Launcher
// ---------------------------------------------------------------------------

export async function resolveTvTarget() {
  const envIp = (process.env.SAMSUNG_TV_IP || "").trim();
  const envName = (process.env.SPOTIFY_TV_DEVICE_NAME || "").trim();

  try {
    const health = await getSmartMediaHealth();
    const tv = health?.tv || {};
    return {
      ip: envIp || tv.ip || "10.0.1.197",
      name: envName || tv.name || "[TV] TV Samsung Q80",
      online: Boolean(tv.online),
      smartMediaStatus: health?.status || "idle",
    };
  } catch {
    return {
      ip: envIp || "10.0.1.197",
      name: envName || "[TV] TV Samsung Q80",
      online: false,
      smartMediaStatus: "unknown",
    };
  }
}

async function checkTvHttpOnline(tvIp, timeoutMs = 2500) {
  try {
    const res = await fetch(`http://${tvIp}:8001/api/v2/`, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function ensureTvAwake({ maxWaitMs = 22000 } = {}) {
  const target = await resolveTvTarget();

  // If smart-media is currently streaming a movie/series, stop it cleanly first
  if (
    target.smartMediaStatus === "playing" ||
    target.smartMediaStatus === "paused" ||
    target.smartMediaStatus === "prebuffering"
  ) {
    try {
      await callSmartMediaTool("control_tv_playback", { action: "stop" });
    } catch (err) {
      console.warn("[Spotify] Could not stop active smart-media playback:", err.message);
    }
  }

  const alreadyOnline = target.online || (await checkTvHttpOnline(target.ip));
  if (alreadyOnline) {
    return { ...target, online: true, woken: false };
  }

  // Wake TV via smart-media Wake-on-LAN
  try {
    await callSmartMediaTool("tv_power", { action: "wake" });
  } catch (err) {
    console.warn("[Spotify] smart-media tv_power wake error:", err.message);
  }

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    if (await checkTvHttpOnline(target.ip, 2500)) {
      // Small grace period for Tizen network/app services to finish booting
      await sleep(2000);
      return { ...target, online: true, woken: true };
    }
    await sleep(1500);
  }

  return { ...target, online: false, woken: true };
}

export async function getTvSpotifyAppStatus(tvIp, appId = null) {
  const id = appId || (process.env.SPOTIFY_TV_APP_ID || DEFAULT_SPOTIFY_TV_APP_ID).trim();
  const res = await fetch(`http://${tvIp}:8001/api/v2/applications/${id}`, {
    method: "GET",
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) {
    throw new Error(`Samsung TV app status HTTP ${res.status}`);
  }
  return await res.json();
}

export async function launchSpotifyAppOnTv(tvIp, appId = null) {
  const id = appId || (process.env.SPOTIFY_TV_APP_ID || DEFAULT_SPOTIFY_TV_APP_ID).trim();
  try {
    const status = await getTvSpotifyAppStatus(tvIp, id);
    if (status?.running && status?.visible) {
      return { ok: true, launched: false, alreadyVisible: true, status };
    }
  } catch {
    // Continue and try launching
  }

  const res = await fetch(`http://${tvIp}:8001/api/v2/applications/${id}`, {
    method: "POST",
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) {
    throw new Error(`Failed to launch Spotify on Samsung TV (HTTP ${res.status})`);
  }

  return { ok: true, launched: true, alreadyVisible: false };
}

// ---------------------------------------------------------------------------
// Spotify Connect Device Matching & Search
// ---------------------------------------------------------------------------

export async function listSpotifyDevices() {
  const { data } = await spotifyFetch("/me/player/devices");
  return Array.isArray(data?.devices) ? data.devices : [];
}

export function pickTvSpotifyDevice(devices = [], preferredName = "") {
  if (!Array.isArray(devices) || devices.length === 0) return null;

  const explicit = (preferredName || process.env.SPOTIFY_TV_DEVICE_NAME || "")
    .trim()
    .toLowerCase();

  // 1. Exact or substring match against explicit/known TV name
  if (explicit) {
    const tokens = explicit
      .replace(/\[tv\]/gi, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    const exact = devices.find((d) => String(d.name || "").toLowerCase() === explicit);
    if (exact) return exact;

    const partial = devices.find((d) => {
      const n = String(d.name || "").toLowerCase();
      return n.includes(explicit) || (tokens.length > 0 && tokens.every((t) => n.includes(t)));
    });
    if (partial) return partial;
  }

  // 2. Match Samsung / Q80 / QLED TV device
  const samsungTv = devices.find((d) => {
    const n = String(d.name || "").toLowerCase();
    return n.includes("q80") || n.includes("samsung") || n.includes("tizen");
  });
  if (samsungTv) return samsungTv;

  // 3. Match any device of type TV
  const anyTv = devices.find((d) => String(d.type || "").toLowerCase() === "tv");
  if (anyTv) return anyTv;

  // 4. Fallback to device whose name contains "tv"
  const namedTv = devices.find((d) => /\btv\b/i.test(String(d.name || "")));
  return namedTv || null;
}

export async function waitForTvSpotifyDevice(
  preferredName = "",
  { maxWaitMs = 20000, pollIntervalMs = 1500 } = {}
) {
  const deadline = Date.now() + maxWaitMs;
  let lastDevices = [];

  while (Date.now() <= deadline) {
    lastDevices = await listSpotifyDevices();
    const match = pickTvSpotifyDevice(lastDevices, preferredName);
    if (match && !match.is_restricted) {
      return { found: true, device: match, allDevices: lastDevices };
    }
    if (Date.now() + pollIntervalMs > deadline) break;
    await sleep(pollIntervalMs);
  }

  return { found: false, device: null, allDevices: lastDevices };
}

function formatTrackItem(item) {
  return {
    type: "track",
    id: item.id,
    name: item.name,
    artists: (item.artists || []).map((a) => a.name).join(", "),
    album: item.album?.name || "",
    durationSec: Math.round((item.duration_ms || 0) / 1000),
    uri: item.uri,
    url: item.external_urls?.spotify || "",
  };
}

function formatSearchItem(item, type) {
  if (!item) return null;
  if (type === "track") return formatTrackItem(item);
  if (type === "album") {
    return {
      type: "album",
      id: item.id,
      name: item.name,
      artists: (item.artists || []).map((a) => a.name).join(", "),
      totalTracks: item.total_tracks || 0,
      uri: item.uri,
      url: item.external_urls?.spotify || "",
    };
  }
  if (type === "artist") {
    return {
      type: "artist",
      id: item.id,
      name: item.name,
      genres: (item.genres || []).slice(0, 3),
      uri: item.uri,
      url: item.external_urls?.spotify || "",
    };
  }
  if (type === "playlist") {
    return {
      type: "playlist",
      id: item.id,
      name: item.name,
      owner: item.owner?.display_name || "",
      totalTracks: item.tracks?.total || 0,
      uri: item.uri,
      url: item.external_urls?.spotify || "",
    };
  }
  return null;
}

export async function searchSpotify({ query, type = "track", limit = 5 } = {}) {
  const q = String(query || "").trim();
  if (!q) {
    return { ok: false, error: "יש לציין שם שיר, אמן, אלבום או פלייליסט לחיפוש." };
  }
  const cleanType = ["track", "album", "artist", "playlist"].includes(
    String(type || "").toLowerCase()
  )
    ? String(type).toLowerCase()
    : "track";
  const clampedLimit = Math.max(1, Math.min(10, Number(limit) || 5));

  const params = new URLSearchParams({
    q,
    type: cleanType,
    limit: String(clampedLimit),
    market: "from_token",
  });

  const { data } = await spotifyFetch(`/search?${params.toString()}`);
  const bucketKey = `${cleanType}s`;
  const rawItems = (data?.[bucketKey]?.items || []).filter(Boolean);
  const results = rawItems.map((it) => formatSearchItem(it, cleanType)).filter(Boolean);

  return {
    ok: true,
    query: q,
    type: cleanType,
    count: results.length,
    results,
  };
}

// ---------------------------------------------------------------------------
// High-Level All-in-One: Wake TV -> Open Spotify -> Play Song/Context on TV
// ---------------------------------------------------------------------------

export async function playSpotifyOnTv({
  query = "",
  spotifyUri = "",
  type = "track",
  volume = null,
  shuffle = null,
  wakeTv = true,
} = {}) {
  if (!isSpotifyConfigured()) {
    return {
      ok: false,
      error:
        "ספוטיפיי עדיין לא מחובר לבוט. יש להריץ את סקריפט ההתחברות החד-פעמי `node scripts/spotify-oauth-setup.js`.",
    };
  }

  const cleanUri = String(spotifyUri || "").trim();
  const cleanQuery = String(query || "").trim();
  if (!cleanUri && !cleanQuery) {
    return { ok: false, error: "יש לציין שם שיר/אמן/פלייליסט (query) או spotify_uri." };
  }

  // Run Spotify search in parallel with waking the TV and opening Spotify app
  const searchPromise = cleanUri
    ? Promise.resolve({
        ok: true,
        results: [{ type: cleanUri.split(":")[1] || "track", uri: cleanUri, name: cleanUri }],
      })
    : searchSpotify({ query: cleanQuery, type, limit: 5 });

  const tvPrepPromise = (async () => {
    const tv = wakeTv ? await ensureTvAwake() : await resolveTvTarget();
    let appResult = { ok: false, launched: false };
    if (tv.online) {
      try {
        appResult = await launchSpotifyAppOnTv(tv.ip);
      } catch (err) {
        console.warn("[Spotify] Failed to launch Spotify app on TV:", err.message);
      }
    }
    return { tv, appResult };
  })();

  const [searchRes, { tv, appResult }] = await Promise.all([searchPromise, tvPrepPromise]);

  if (!searchRes.ok || !searchRes.results || searchRes.results.length === 0) {
    return {
      ok: false,
      error: `לא נמצאו תוצאות בספוטיפיי עבור "${cleanQuery}".`,
      tvOnline: tv.online,
      tvWoken: Boolean(tv.woken),
      appLaunched: Boolean(appResult.launched),
    };
  }

  const selected = searchRes.results[0];

  // Wait for the TV to appear in Spotify Connect devices
  const waitMs = appResult.launched || tv.woken ? 22000 : 8000;
  const { found, device, allDevices } = await waitForTvSpotifyDevice(tv.name, {
    maxWaitMs: waitMs,
    pollIntervalMs: 1500,
  });

  if (!found || !device) {
    return {
      ok: false,
      error: tv.online
        ? "הטלוויזיה דולקת ואפליקציית ספוטיפיי הופעלה, אך הטלוויזיה עדיין לא הופיעה כמכשיר Spotify Connect. ודא שמחוברים לאותו חשבון Spotify Premium בטלוויזיה."
        : "לא הצלחתי להעיר את הטלוויזיה (Wake-on-LAN) והטלוויזיה לא זמינה כרגע ב-Spotify Connect.",
      matchedTrack: selected,
      tvOnline: tv.online,
      tvWoken: Boolean(tv.woken),
      appLaunched: Boolean(appResult.launched),
      availableDevices: allDevices.map((d) => ({
        name: d.name,
        type: d.type,
        isActive: d.is_active,
      })),
    };
  }

  // Optional volume / shuffle adjustments
  if (volume !== null && volume !== undefined && Number.isFinite(Number(volume))) {
    const vol = Math.max(0, Math.min(100, Math.round(Number(volume))));
    try {
      await spotifyFetch(
        `/me/player/volume?volume_percent=${vol}&device_id=${encodeURIComponent(device.id)}`,
        { method: "PUT" }
      );
    } catch (err) {
      console.warn("[Spotify] Volume set skipped:", err.message);
    }
  }

  if (typeof shuffle === "boolean") {
    try {
      await spotifyFetch(
        `/me/player/shuffle?state=${shuffle}&device_id=${encodeURIComponent(device.id)}`,
        { method: "PUT" }
      );
    } catch (err) {
      console.warn("[Spotify] Shuffle set skipped:", err.message);
    }
  }

  const playBody =
    selected.type === "track" || selected.uri.startsWith("spotify:track:")
      ? { uris: [selected.uri] }
      : { context_uri: selected.uri };

  // Start playback on the TV (retry once if TV app is still initializing Spotify Connect)
  let lastPlayErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await spotifyFetch(
        `/me/player/play?device_id=${encodeURIComponent(device.id)}`,
        { method: "PUT", body: playBody }
      );
      lastPlayErr = null;
      break;
    } catch (err) {
      lastPlayErr = err;
      if (err?.status === 403 && /PREMIUM/i.test(`${err.reason} ${err.message}`)) {
        return {
          ok: false,
          error: "שליטה בניגון מרחוק דרך Spotify API דורשת מנוי Spotify Premium.",
          matchedTrack: selected,
        };
      }
      if (attempt < 2 && (err?.status === 404 || err?.status === 502 || err?.status === 503)) {
        await sleep(2000);
        continue;
      }
      break;
    }
  }

  if (lastPlayErr) {
    return {
      ok: false,
      error: `הטלוויזיה זוהתה (${device.name}) אך הניגון נכשל: ${lastPlayErr.message}`,
      matchedTrack: selected,
      device: { id: device.id, name: device.name, type: device.type },
    };
  }

  return {
    ok: true,
    tvWoken: Boolean(tv.woken),
    appLaunched: Boolean(appResult.launched),
    device: {
      id: device.id,
      name: device.name,
      type: device.type,
      volumePercent: device.volume_percent,
    },
    playing: selected,
    alternatives: searchRes.results.slice(1, 4),
  };
}

// ---------------------------------------------------------------------------
// Playback Controls & Live Status
// ---------------------------------------------------------------------------

export async function controlSpotifyPlayback({
  action,
  volume = null,
  query = "",
  spotifyUri = "",
} = {}) {
  if (!isSpotifyConfigured()) {
    return {
      ok: false,
      error: "ספוטיפיי עדיין לא מחובר לבוט.",
    };
  }

  const act = String(action || "").trim().toLowerCase();
  const devices = await listSpotifyDevices();
  const activeDevice = devices.find((d) => d.is_active) || pickTvSpotifyDevice(devices);
  const deviceParam = activeDevice ? `device_id=${encodeURIComponent(activeDevice.id)}` : "";

  if (act === "pause") {
    await spotifyFetch(`/me/player/pause${deviceParam ? `?${deviceParam}` : ""}`, {
      method: "PUT",
    });
    return { ok: true, action: "pause", device: activeDevice?.name || null };
  }

  if (act === "play" || act === "resume") {
    await spotifyFetch(`/me/player/play${deviceParam ? `?${deviceParam}` : ""}`, {
      method: "PUT",
    });
    return { ok: true, action: "play", device: activeDevice?.name || null };
  }

  if (act === "next" || act === "skip") {
    await spotifyFetch(`/me/player/next${deviceParam ? `?${deviceParam}` : ""}`, {
      method: "POST",
    });
    return { ok: true, action: "next", device: activeDevice?.name || null };
  }

  if (act === "previous" || act === "prev") {
    await spotifyFetch(`/me/player/previous${deviceParam ? `?${deviceParam}` : ""}`, {
      method: "POST",
    });
    return { ok: true, action: "previous", device: activeDevice?.name || null };
  }

  if (act === "volume") {
    if (volume === null || volume === undefined || !Number.isFinite(Number(volume))) {
      return { ok: false, error: "יש לציין עוצמת שמע בין 0 ל-100." };
    }
    const vol = Math.max(0, Math.min(100, Math.round(Number(volume))));
    await spotifyFetch(
      `/me/player/volume?volume_percent=${vol}${deviceParam ? `&${deviceParam}` : ""}`,
      { method: "PUT" }
    );
    return { ok: true, action: "volume", volume: vol, device: activeDevice?.name || null };
  }

  if (act === "shuffle_on" || act === "shuffle_off") {
    const state = act === "shuffle_on";
    await spotifyFetch(
      `/me/player/shuffle?state=${state}${deviceParam ? `&${deviceParam}` : ""}`,
      { method: "PUT" }
    );
    return { ok: true, action: act, shuffle: state, device: activeDevice?.name || null };
  }

  if (act === "queue") {
    let uri = String(spotifyUri || "").trim();
    let queuedItem = null;
    if (!uri && query) {
      const searchRes = await searchSpotify({ query, type: "track", limit: 1 });
      if (!searchRes.ok || !searchRes.results?.length) {
        return { ok: false, error: `לא נמצא שיר בשם "${query}" להוספה לתור.` };
      }
      queuedItem = searchRes.results[0];
      uri = queuedItem.uri;
    }
    if (!uri) {
      return { ok: false, error: "יש לציין שם שיר או URI להוספה לתור." };
    }
    await spotifyFetch(
      `/me/player/queue?uri=${encodeURIComponent(uri)}${deviceParam ? `&${deviceParam}` : ""}`,
      { method: "POST" }
    );
    return {
      ok: true,
      action: "queue",
      queued: queuedItem || { uri },
      device: activeDevice?.name || null,
    };
  }

  return {
    ok: false,
    error: `פעולת Spotify לא מוכרת: ${act}. פעולות נתמכות: play, pause, next, previous, volume, shuffle_on, shuffle_off, queue.`,
  };
}

export async function getSpotifyStatus() {
  if (!isSpotifyConfigured()) {
    return {
      ok: false,
      configured: false,
      error: "ספוטיפיי עדיין לא מחובר לבוט.",
    };
  }

  const [playerRes, devices] = await Promise.all([
    spotifyFetch("/me/player").catch(() => ({ data: null })),
    listSpotifyDevices().catch(() => []),
  ]);

  const player = playerRes?.data;
  const item = player?.item;

  return {
    ok: true,
    configured: true,
    isPlaying: Boolean(player?.is_playing),
    shuffleState: Boolean(player?.shuffle_state),
    progressSec: player?.progress_ms ? Math.round(player.progress_ms / 1000) : 0,
    device: player?.device
      ? {
          id: player.device.id,
          name: player.device.name,
          type: player.device.type,
          volumePercent: player.device.volume_percent,
        }
      : null,
    track: item ? formatTrackItem(item) : null,
    devices: devices.map((d) => ({
      id: d.id,
      name: d.name,
      type: d.type,
      isActive: d.is_active,
      volumePercent: d.volume_percent,
    })),
  };
}
