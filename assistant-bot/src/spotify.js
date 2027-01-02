import fs from "node:fs";
import path from "node:path";
import { callSmartMediaTool, getSmartMediaHealth } from "./smartMedia.js";

export const SPOTIFY_SCOPES = [
  "user-read-playback-state",
  "user-modify-playback-state",
  "user-read-currently-playing",
  "user-read-private",
  "playlist-read-private",
  "playlist-modify-private",
];

export const DEFAULT_SPOTIFY_TV_APP_ID = "3201606009684";
export const TV_RADIO_PLAYLIST_NAME = "Batyah TV";
const SPOTIFY_TOKEN_ENDPOINT = "https://accounts.spotify.com/api/token";
const SPOTIFY_API_BASE = "https://api.spotify.com/v1";

// Per-account in-memory access token cache: accountKey -> { accessToken, expiresAt }
const accessTokenCache = new Map();
// Per-account cached reusable 1-song private playlist ID for native Spotify Autoplay
const radioPlaylistIdCache = new Map();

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

export function getSpotifyAccountsFilePath() {
  const configured = (process.env.SPOTIFY_ACCOUNTS_FILE || "").trim();
  if (configured) return configured;
  const appPath = "/app/secrets/spotify-accounts.json";
  if (fs.existsSync(appPath)) return appPath;
  const tokenDir = path.dirname(getSpotifyTokenFilePath());
  return path.join(tokenDir, "spotify-accounts.json");
}

function readJsonFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch (err) {
    console.warn(`[Spotify] Failed to parse ${filePath}:`, err.message);
    return null;
  }
}

function normalizeAccountRecord(raw, fallbackIdx = 1) {
  if (!raw || typeof raw !== "object") return null;
  const clientId = String(raw.client_id || raw.clientId || process.env.SPOTIFY_CLIENT_ID || "").trim();
  const clientSecret = String(
    raw.client_secret || raw.clientSecret || process.env.SPOTIFY_CLIENT_SECRET || ""
  ).trim();
  const refreshToken = String(raw.refresh_token || raw.refreshToken || "").trim();
  if (!clientId || !clientSecret || !refreshToken) return null;

  const id = String(raw.id || raw.user_id || `account-${fallbackIdx}`).trim();
  const displayName = String(raw.displayName || raw.display_name || raw.label || id).trim();
  return {
    id,
    displayName,
    clientId,
    clientSecret,
    refreshToken,
    source: raw.source || "file",
  };
}

/**
 * Loads all configured Spotify accounts (Duo / Family support).
 * Reads from:
 *   1. secrets/spotify-accounts.json (multi-account array)
 *   2. secrets/spotify-oauth-token.json (legacy single-account file)
 *   3. Environment variables SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET / SPOTIFY_REFRESH_TOKEN
 * Deduplicates by refreshToken and Spotify user id.
 */
export function getSpotifyAccounts() {
  const accounts = [];
  const seenRefreshTokens = new Set();
  const seenIds = new Set();

  const pushAccount = (raw, source) => {
    const norm = normalizeAccountRecord({ ...raw, source }, accounts.length + 1);
    if (!norm) return;
    if (seenRefreshTokens.has(norm.refreshToken)) return;
    if (norm.id && !norm.id.startsWith("account-") && seenIds.has(norm.id)) return;
    seenRefreshTokens.add(norm.refreshToken);
    if (norm.id && !norm.id.startsWith("account-")) seenIds.add(norm.id);
    accounts.push(norm);
  };

  // 1. Multi-account file
  const multiFile = readJsonFileSafe(getSpotifyAccountsFilePath());
  if (multiFile) {
    const list = Array.isArray(multiFile)
      ? multiFile
      : Array.isArray(multiFile.accounts)
        ? multiFile.accounts
        : [];
    for (const entry of list) {
      pushAccount(entry, "accounts-file");
    }
  }

  // 2. Legacy single-account token file
  const singleFile = readJsonFileSafe(getSpotifyTokenFilePath());
  if (singleFile) {
    pushAccount(singleFile, "token-file");
  }

  // 3. Env vars fallback
  const envRefresh = (process.env.SPOTIFY_REFRESH_TOKEN || "").trim();
  if (envRefresh) {
    pushAccount(
      {
        id: (process.env.SPOTIFY_ACCOUNT_ID || "env-default").trim(),
        displayName: (process.env.SPOTIFY_ACCOUNT_NAME || "Default").trim(),
        client_id: process.env.SPOTIFY_CLIENT_ID,
        client_secret: process.env.SPOTIFY_CLIENT_SECRET,
        refresh_token: envRefresh,
      },
      "env"
    );
  }

  return accounts;
}

export function getSpotifyCredentials() {
  const accounts = getSpotifyAccounts();
  const first = accounts[0];
  return {
    clientId: first?.clientId || (process.env.SPOTIFY_CLIENT_ID || "").trim(),
    clientSecret: first?.clientSecret || (process.env.SPOTIFY_CLIENT_SECRET || "").trim(),
    refreshToken: first?.refreshToken || (process.env.SPOTIFY_REFRESH_TOKEN || "").trim(),
    tokenFile: getSpotifyTokenFilePath(),
    accountsFile: getSpotifyAccountsFilePath(),
    accountCount: accounts.length,
  };
}

export function isSpotifyConfigured() {
  return getSpotifyAccounts().length > 0;
}

export function resetSpotifyTokenCache() {
  accessTokenCache.clear();
  radioPlaylistIdCache.clear();
}

function getAccountCacheKey(account) {
  return `${account.id}:${account.refreshToken.slice(0, 12)}`;
}

async function getAccessTokenForAccount(account, { forceRefresh = false } = {}) {
  if (!account) {
    throw new Error(
      "ספוטיפיי עדיין לא מחובר. יש להריץ את סקריפט ההגדרה scripts/spotify-oauth-setup.js."
    );
  }

  const key = getAccountCacheKey(account);
  const cached = accessTokenCache.get(key);
  const now = Date.now();
  if (!forceRefresh && cached && now < cached.expiresAt - 30_000) {
    return cached.accessToken;
  }

  const basicAuth = Buffer.from(`${account.clientId}:${account.clientSecret}`).toString("base64");
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: account.refreshToken,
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
      `Spotify OAuth token refresh failed for ${account.displayName} (${res.status}): ${
        data.error_description || data.error || "unknown error"
      }`
    );
  }

  accessTokenCache.set(key, {
    accessToken: data.access_token,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
  });

  return data.access_token;
}

async function spotifyFetch(
  endpoint,
  { method = "GET", body = null, timeoutMs = 12000, account = null } = {}
) {
  const targetAccount = account || getSpotifyAccounts()[0];
  if (!targetAccount) {
    throw new Error(
      "ספוטיפיי עדיין לא מחובר. יש להריץ את סקריפט ההגדרה scripts/spotify-oauth-setup.js."
    );
  }

  const url = endpoint.startsWith("http") ? endpoint : `${SPOTIFY_API_BASE}${endpoint}`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getAccessTokenForAccount(targetAccount, { forceRefresh: attempt > 0 });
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
      accessTokenCache.delete(getAccountCacheKey(targetAccount));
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

  throw new Error(`Spotify API authentication failed for ${targetAccount.displayName}.`);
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
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    const powerState = String(data?.device?.PowerState || "").toLowerCase();
    // Samsung QLED Instant-On standby still responds on port 8001 with PowerState="standby"
    if (powerState === "standby") return false;
    return true;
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

  const alreadyOnline = await checkTvHttpOnline(target.ip);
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
// Spotify Connect Multi-Account Device Discovery & Search
// ---------------------------------------------------------------------------

export async function listSpotifyDevices(account = null) {
  const { data } = await spotifyFetch("/me/player/devices", { account });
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

/**
 * Inspects all configured Spotify accounts in parallel to see who is currently
 * playing or connected to the TV.
 */
async function inspectAllAccounts(preferredTvName = "") {
  const accounts = getSpotifyAccounts();
  const snapshots = await Promise.all(
    accounts.map(async (account) => {
      const [playerRes, devices] = await Promise.all([
        spotifyFetch("/me/player", { account }).catch(() => ({ data: null })),
        listSpotifyDevices(account).catch(() => []),
      ]);
      const player = playerRes?.data || null;
      const tvDevice = pickTvSpotifyDevice(devices, preferredTvName);
      const activeDevice = devices.find((d) => d.is_active) || player?.device || null;
      const isPlayingOnTv = Boolean(
        player?.is_playing &&
          player?.device &&
          (pickTvSpotifyDevice([player.device], preferredTvName) !== null)
      );
      return {
        account,
        player,
        devices,
        tvDevice,
        activeDevice,
        isPlaying: Boolean(player?.is_playing),
        isPlayingOnTv,
      };
    })
  );
  return snapshots;
}

/**
 * Picks the best account snapshot for controlling playback:
 *   1. Account actively playing on the TV
 *   2. Account with TV currently visible in Spotify Connect (preferring active)
 *   3. Account actively playing on any device
 *   4. Account with any active device
 *   5. First configured account
 */
export function selectBestAccountSnapshot(snapshots = []) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return null;

  const playingTv = snapshots.find((s) => s.isPlayingOnTv);
  if (playingTv) return playingTv;

  const activeTv = snapshots.find((s) => s.tvDevice && s.tvDevice.is_active && !s.tvDevice.is_restricted);
  if (activeTv) return activeTv;

  const visibleTv = snapshots.find((s) => s.tvDevice && !s.tvDevice.is_restricted);
  if (visibleTv) return visibleTv;

  const playingAny = snapshots.find((s) => s.isPlaying);
  if (playingAny) return playingAny;

  const anyActive = snapshots.find((s) => s.activeDevice);
  if (anyActive) return anyActive;

  return snapshots[0];
}

export async function waitForTvSpotifyDeviceAcrossAccounts(
  preferredName = "",
  { maxWaitMs = 20000, pollIntervalMs = 1500 } = {}
) {
  const accounts = getSpotifyAccounts();
  const deadline = Date.now() + maxWaitMs;
  let lastAllDevices = [];

  while (Date.now() <= deadline) {
    const perAccount = await Promise.all(
      accounts.map(async (account) => {
        const devices = await listSpotifyDevices(account).catch(() => []);
        const tvDevice = pickTvSpotifyDevice(devices, preferredName);
        return { account, devices, tvDevice };
      })
    );

    lastAllDevices = perAccount.flatMap((p) =>
      p.devices.map((d) => ({ ...d, _accountName: p.account.displayName }))
    );

    // Prefer an account where the TV is already active, else any account that sees the TV
    const activeMatch = perAccount.find(
      (p) => p.tvDevice && p.tvDevice.is_active && !p.tvDevice.is_restricted
    );
    const anyMatch =
      activeMatch || perAccount.find((p) => p.tvDevice && !p.tvDevice.is_restricted);

    if (anyMatch) {
      return {
        found: true,
        account: anyMatch.account,
        device: anyMatch.tvDevice,
        allDevices: lastAllDevices,
      };
    }

    if (Date.now() + pollIntervalMs > deadline) break;
    await sleep(pollIntervalMs);
  }

  return { found: false, account: null, device: null, allDevices: lastAllDevices };
}

function formatTrackItem(item) {
  return {
    type: "track",
    id: item.id,
    name: item.name,
    artists: (item.artists || []).map((a) => a.name).join(", "),
    primaryArtist: item.artists?.[0]?.name || "",
    artistNames: (item.artists || []).map((a) => a.name).filter(Boolean),
    album: item.album?.name || "",
    durationSec: Math.round((item.duration_ms || 0) / 1000),
    popularity: typeof item.popularity === "number" ? item.popularity : null,
    uri: item.uri,
    url: item.external_urls?.spotify || "",
  };
}

const UNWANTED_VARIANT_PATTERNS = [
  { key: "karaoke", re: /\bkaraoke\b|קריוקי/i },
  { key: "tribute", re: /\btribute\b|originally performed/i },
  { key: "cover", re: /\bcover\b|קאבר/i },
  { key: "instrumental", re: /\binstrumental\b|אינסטרומנטל/i },
  { key: "lullaby", re: /\blullaby\b|music box|8-?bit|ringtone/i },
  { key: "sped", re: /\bsped up\b|\bslowed\b|\breverb\b/i },
  { key: "remix", re: /\bremix\b|רמיקס/i },
  { key: "live", re: /\blive\b|\bבלייב\b|\bבהופעה\b|לייב/i },
];

function normalizeSearchText(str = "") {
  return String(str || "")
    .toLowerCase()
    .replace(/['"`׳״.,!?()[\]{}:;–—\-_/\\]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeSearchText(str = "") {
  return normalizeSearchText(str)
    .split(" ")
    .filter((t) => t.length >= 2);
}

/**
 * Ranks and deduplicates Spotify track search results:
 * - Boosts exact/strong title matches and artist matches
 * - Boosts higher Spotify popularity when present
 * - Demotes Karaoke / Cover / Tribute / Remix / Live versions unless explicitly requested
 */
export function rankSpotifyTracks(tracks = [], query = "") {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];

  const normQuery = normalizeSearchText(query);
  const queryTokens = tokenizeSearchText(query);

  const scored = [];
  const seenUris = new Set();
  const seenTrackArtist = new Set();

  for (let i = 0; i < tracks.length; i++) {
    const t = tracks[i];
    if (!t || !t.uri || seenUris.has(t.uri)) continue;
    seenUris.add(t.uri);

    const normTitle = normalizeSearchText(t.name);
    const normArtists = normalizeSearchText(t.artists);
    const dedupeKey = `${normTitle}::${normalizeSearchText(t.primaryArtist || t.artists)}`;
    if (seenTrackArtist.has(dedupeKey)) continue;
    seenTrackArtist.add(dedupeKey);

    const titleTokens = tokenizeSearchText(t.name);
    const artistTokens = tokenizeSearchText(t.artists);

    let score = 0;
    // Slight preference for Spotify's native relevance rank
    score += Math.max(0, 15 - i * 1.5);

    // Popularity signal (0-100 -> up to +20)
    if (typeof t.popularity === "number") {
      score += t.popularity * 0.2;
    }

    // Exact title match or query starts/contains title
    const exactTitleMatch = normTitle && (normTitle === normQuery || normQuery.includes(normTitle));
    if (exactTitleMatch) {
      score += 40;
    }

    // Title token overlap
    let titleMatches = 0;
    for (const qt of queryTokens) {
      if (titleTokens.some((tt) => tt === qt || tt.includes(qt) || qt.includes(tt))) {
        titleMatches++;
      }
    }
    const titleCoverage = queryTokens.length > 0 ? titleMatches / queryTokens.length : 0;
    score += titleCoverage * 30;

    // Artist match check (did the user specify this artist?)
    const artistMatched =
      artistTokens.length > 0 &&
      queryTokens.some((qt) => artistTokens.some((at) => at === qt || (qt.length >= 3 && at.includes(qt))));
    if (artistMatched) {
      score += 38;
    }

    // Demote unwanted variants (karaoke/cover/live/remix) unless user explicitly asked for them
    const combinedMeta = `${t.name || ""} ${t.album || ""} ${t.artists || ""}`;
    let isVariant = false;
    for (const pat of UNWANTED_VARIANT_PATTERNS) {
      if (pat.re.test(combinedMeta) && !pat.re.test(query)) {
        score -= pat.key === "live" || pat.key === "remix" ? 22 : 45;
        isVariant = true;
      }
    }

    scored.push({
      ...t,
      _score: Math.round(score * 10) / 10,
      _artistMatched: artistMatched,
      _exactTitleMatch: Boolean(exactTitleMatch),
      _titleCoverage: titleCoverage,
      _isVariant: isVariant,
    });
  }

  scored.sort((a, b) => b._score - a._score);
  return scored;
}

/**
 * Determines whether a Spotify track search is ambiguous enough that we should
 * ask the user to pick via Telegram inline buttons instead of guessing blindly.
 */
export function assessTrackAmbiguity(rankedTracks = [], query = "") {
  if (!Array.isArray(rankedTracks) || rankedTracks.length <= 1) {
    return { ambiguous: false, reason: "single_or_empty" };
  }

  const top = rankedTracks[0];
  const second = rankedTracks[1];

  // If user explicitly mentioned the top track's artist (e.g. "מה אני נראה לך פלד"), play directly!
  if (top._artistMatched && !second._artistMatched) {
    return { ambiguous: false, reason: "artist_matched" };
  }
  if (top._artistMatched && top._score - second._score >= 12) {
    return { ambiguous: false, reason: "artist_and_score_clear" };
  }

  // Check if multiple distinct artists have strong matches for the same/similar title
  const topArtistNorm = normalizeSearchText(top.primaryArtist || top.artists);
  const competingArtists = rankedTracks.slice(1, 5).filter((cand) => {
    const candArtistNorm = normalizeSearchText(cand.primaryArtist || cand.artists);
    if (!candArtistNorm || candArtistNorm === topArtistNorm) return false;
    if (cand._isVariant) return false;
    const scoreClose = top._score - cand._score <= 22;
    const titleAlsoMatches = cand._exactTitleMatch || cand._titleCoverage >= 0.6;
    return scoreClose && titleAlsoMatches;
  });

  if (competingArtists.length > 0) {
    return { ambiguous: true, reason: "multiple_artists_match_title" };
  }

  // If the top match barely overlaps with the query words at all, ask instead of playing random music
  if (!top._exactTitleMatch && top._titleCoverage < 0.4 && !top._artistMatched) {
    return { ambiguous: true, reason: "low_match_confidence" };
  }

  return { ambiguous: false, reason: "clear_winner" };
}

function stripInternalScoreFields(track) {
  if (!track || typeof track !== "object") return track;
  const { _score, _artistMatched, _exactTitleMatch, _titleCoverage, _isVariant, ...clean } = track;
  return clean;
}

/**
 * Prepares a reusable 1-song private playlist ("Batyah TV") on the active account
 * containing ONLY the requested track.
 *
 * Why: Spotify's PUT /me/player/play with a raw `uris` array disables Spotify's native
 * Autoplay/Radio on Samsung TVs, stopping after 1 song. Playing a 1-track playlist via
 * `context_uri` (with repeat=off) plays the exact requested song and then immediately
 * hands off to Spotify's OWN native Autoplay algorithm to choose all subsequent songs.
 */
export async function prepareSingleTrackAutoplayContext(account, trackUri) {
  if (!account || !trackUri) return null;

  let playlistId = radioPlaylistIdCache.get(account.id) || null;

  if (!playlistId) {
    const { data } = await spotifyFetch("/me/playlists?limit=50", { account });
    const existing = (data?.items || []).find(
      (p) => p && String(p.name || "").trim() === TV_RADIO_PLAYLIST_NAME
    );
    if (existing?.id) {
      playlistId = existing.id;
    } else {
      const created = await spotifyFetch("/me/playlists", {
        method: "POST",
        account,
        body: {
          name: TV_RADIO_PLAYLIST_NAME,
          description: "Auto-managed single-track launcher for native Spotify Autoplay on TV",
          public: false,
        },
      });
      playlistId = created?.data?.id || null;
    }
    if (playlistId) {
      radioPlaylistIdCache.set(account.id, playlistId);
    }
  }

  if (!playlistId) return null;

  // Replace playlist contents with ONLY the requested track (2026 Spotify API uses /items)
  try {
    await spotifyFetch(`/playlists/${encodeURIComponent(playlistId)}/items`, {
      method: "PUT",
      account,
      body: { uris: [trackUri] },
    });
  } catch (err) {
    if (err?.status === 404) {
      await spotifyFetch(`/playlists/${encodeURIComponent(playlistId)}/tracks`, {
        method: "PUT",
        account,
        body: { uris: [trackUri] },
      });
    } else {
      throw err;
    }
  }

  return `spotify:playlist:${playlistId}`;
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

export async function searchSpotify({ query, type = "track", limit = 5, account = null } = {}) {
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

  const { data } = await spotifyFetch(`/search?${params.toString()}`, { account });
  const bucketKey = `${cleanType}s`;
  const rawItems = (data?.[bucketKey]?.items || []).filter(Boolean);
  let results = rawItems.map((it) => formatSearchItem(it, cleanType)).filter(Boolean);

  let ambiguity = { ambiguous: false, reason: "non_track" };
  if (cleanType === "track") {
    const ranked = rankSpotifyTracks(results, q);
    ambiguity = assessTrackAmbiguity(ranked, q);
    results = ranked.map(stripInternalScoreFields);
  }

  return {
    ok: true,
    query: q,
    type: cleanType,
    count: results.length,
    ambiguous: ambiguity.ambiguous,
    ambiguityReason: ambiguity.reason,
    results,
  };
}

/**
 * Resolves 1..5 candidate queries (for example multiple songs guessed from lyrics)
 * into deduplicated Spotify track options for user selection via inline buttons.
 */
export async function searchSpotifyCandidates({
  query = "",
  queries = [],
  type = "track",
  mode = "play",
  limit = 5,
} = {}) {
  if (!isSpotifyConfigured()) {
    return { ok: false, error: "ספוטיפיי עדיין לא מחובר לבוט." };
  }

  const list = Array.isArray(queries)
    ? queries.map((q) => String(q || "").trim()).filter(Boolean).slice(0, 5)
    : [];

  if (list.length > 0) {
    const searches = await Promise.all(
      list.map((q) => searchSpotify({ query: q, type: "track", limit: 3 }).catch(() => null))
    );
    const seen = new Set();
    const options = [];
    for (const s of searches) {
      const top = s?.ok && Array.isArray(s.results) ? s.results[0] : null;
      if (top && top.uri && !seen.has(top.uri)) {
        seen.add(top.uri);
        options.push(top);
      }
    }
    if (options.length === 0) {
      return { ok: false, error: "לא נמצאו תוצאות מתאימות בספוטיפיי." };
    }
    return {
      ok: true,
      needsChoice: true,
      action: mode === "queue" ? "queue" : "play",
      queries: list,
      count: options.length,
      options: options.slice(0, 5),
    };
  }

  const single = await searchSpotify({ query, type, limit: Math.max(limit, 8) });
  if (!single.ok || !single.results?.length) {
    return { ok: false, error: single.error || `לא נמצאו תוצאות בספוטיפיי עבור "${query}".` };
  }
  return {
    ok: true,
    needsChoice: true,
    action: mode === "queue" ? "queue" : "play",
    query: single.query,
    count: Math.min(limit, single.results.length),
    options: single.results.slice(0, Math.min(limit, 5)),
  };
}

// ---------------------------------------------------------------------------
// High-Level All-in-One: Wake TV -> Open Spotify -> Auto-detect Duo Account -> Play
// ---------------------------------------------------------------------------

export async function playSpotifyOnTv({
  query = "",
  spotifyUri = "",
  type = "track",
  volume = null,
  shuffle = null,
  wakeTv = true,
  confirmIfAmbiguous = true,
} = {}) {
  const accounts = getSpotifyAccounts();
  if (accounts.length === 0) {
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

  let searchRes;
  if (cleanUri) {
    let resolvedTrack = {
      type: cleanUri.split(":")[1] || "track",
      id: cleanUri.split(":")[2] || "",
      uri: cleanUri,
      name: cleanUri,
    };
    if (cleanUri.startsWith("spotify:track:") && resolvedTrack.id) {
      try {
        const trackRes = await spotifyFetch(`/tracks/${encodeURIComponent(resolvedTrack.id)}`, {
          account: accounts[0],
        });
        if (trackRes?.data?.id) {
          resolvedTrack = formatTrackItem(trackRes.data);
        }
      } catch {
        // Keep minimal URI metadata
      }
    }
    searchRes = { ok: true, ambiguous: false, results: [resolvedTrack] };
  } else {
    searchRes = await searchSpotify({ query: cleanQuery, type, limit: 10, account: accounts[0] });
  }

  if (!searchRes.ok || !searchRes.results || searchRes.results.length === 0) {
    return {
      ok: false,
      error: `לא נמצאו תוצאות בספוטיפיי עבור "${cleanQuery}".`,
    };
  }

  // If the search is genuinely ambiguous (e.g. multiple artists have popular songs with this title),
  // ask the user to pick via Telegram inline buttons BEFORE waking the TV or interrupting playback!
  if (confirmIfAmbiguous && !cleanUri && searchRes.ambiguous) {
    return {
      ok: true,
      needsChoice: true,
      action: "play",
      query: cleanQuery,
      ambiguityReason: searchRes.ambiguityReason,
      options: searchRes.results.slice(0, 5),
    };
  }

  const tv = wakeTv ? await ensureTvAwake() : await resolveTvTarget();
  let appResult = { ok: false, launched: false };
  if (tv.online) {
    try {
      appResult = await launchSpotifyAppOnTv(tv.ip);
    } catch (err) {
      console.warn("[Spotify] Failed to launch Spotify app on TV:", err.message);
    }
  }

  const selected = searchRes.results[0];

  const isSingleTrack =
    selected.type === "track" || selected.uri.startsWith("spotify:track:");

  // Wait for the TV to appear in Spotify Connect across ALL configured accounts (Duo support)
  const waitMs = appResult.launched || tv.woken ? 22000 : 8000;
  const { found, account, device, allDevices } = await waitForTvSpotifyDeviceAcrossAccounts(
    tv.name,
    {
      maxWaitMs: waitMs,
      pollIntervalMs: 1500,
    }
  );

  if (!found || !device || !account) {
    const accountNames = accounts.map((a) => a.displayName).join(", ");
    return {
      ok: false,
      error: tv.online
        ? `הטלוויזיה דולקת ואפליקציית ספוטיפיי הופעלה, אך הטלוויזיה לא הופיעה ב-Spotify Connect תחת אף אחד מהחשבונות המחוברים (${accountNames}). אם חשבון אחר במשפחה מחובר כרגע לטלוויזיה, חבר גם אותו דרך scripts/spotify-oauth-setup.js.`
        : "לא הצלחתי להעיר את הטלוויזיה (Wake-on-LAN) והטלוויזיה לא זמינה כרגע ב-Spotify Connect.",
      matchedTrack: selected,
      tvOnline: tv.online,
      tvWoken: Boolean(tv.woken),
      appLaunched: Boolean(appResult.launched),
      checkedAccounts: accounts.map((a) => a.displayName),
      availableDevices: allDevices.map((d) => ({
        name: d.name,
        type: d.type,
        isActive: d.is_active,
        account: d._accountName,
      })),
    };
  }

  // Optional volume / shuffle adjustments
  if (volume !== null && volume !== undefined && Number.isFinite(Number(volume))) {
    const vol = Math.max(0, Math.min(100, Math.round(Number(volume))));
    try {
      await spotifyFetch(
        `/me/player/volume?volume_percent=${vol}&device_id=${encodeURIComponent(device.id)}`,
        { method: "PUT", account }
      );
    } catch (err) {
      console.warn("[Spotify] Volume set skipped:", err.message);
    }
  }

  if (typeof shuffle === "boolean") {
    try {
      await spotifyFetch(
        `/me/player/shuffle?state=${shuffle}&device_id=${encodeURIComponent(device.id)}`,
        { method: "PUT", account }
      );
    } catch (err) {
      console.warn("[Spotify] Shuffle set skipped:", err.message);
    }
  }

  // For a single track, play it via a 1-song private playlist context so Spotify's OWN
  // native Autoplay algorithm immediately takes over and picks all subsequent songs.
  let playBody = null;
  let nativeAutoplay = false;
  let autoplayNote = null;

  if (isSingleTrack) {
    try {
      const playlistContextUri = await prepareSingleTrackAutoplayContext(account, selected.uri);
      if (playlistContextUri) {
        playBody = { context_uri: playlistContextUri, offset: { position: 0 } };
        nativeAutoplay = true;
        // Ensure repeat is off so Spotify's native Autoplay kicks in after the 1 track
        await spotifyFetch(
          `/me/player/repeat?state=off&device_id=${encodeURIComponent(device.id)}`,
          { method: "PUT", account }
        ).catch(() => {});
      }
    } catch (err) {
      console.warn("[Spotify] Native Autoplay playlist context skipped:", err.message);
      autoplayNote =
        err?.status === 403
          ? "יש לאשר מחדש הרשאת playlist-modify-private כדי שספוטיפיי ימשיך אוטומטית לשירים דומים."
          : err.message;
    }
    if (!playBody) {
      playBody = { uris: [selected.uri] };
    }
  } else {
    playBody = { context_uri: selected.uri };
    nativeAutoplay = true;
  }

  // Start playback on the TV (retry if TV app is still initializing Spotify Connect)
  let lastPlayErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await spotifyFetch(
        `/me/player/play?device_id=${encodeURIComponent(device.id)}`,
        { method: "PUT", body: playBody, account }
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
      error: `הטלוויזיה זוהתה (${device.name}) תחת ${account.displayName} אך הניגון נכשל: ${lastPlayErr.message}`,
      matchedTrack: selected,
      account: { id: account.id, displayName: account.displayName },
      device: { id: device.id, name: device.name, type: device.type },
    };
  }

  return {
    ok: true,
    tvWoken: Boolean(tv.woken),
    appLaunched: Boolean(appResult.launched),
    account: { id: account.id, displayName: account.displayName },
    device: {
      id: device.id,
      name: device.name,
      type: device.type,
      volumePercent: device.volume_percent,
    },
    playing: selected,
    nativeAutoplay,
    ...(autoplayNote ? { autoplayNote } : {}),
    alternatives: searchRes.results.slice(1, 4),
  };
}

// ---------------------------------------------------------------------------
// Playback Controls & Live Status (Auto-detects active Duo account)
// ---------------------------------------------------------------------------

export async function controlSpotifyPlayback({
  action,
  volume = null,
  query = "",
  spotifyUri = "",
  confirmIfAmbiguous = true,
} = {}) {
  if (!isSpotifyConfigured()) {
    return {
      ok: false,
      error: "ספוטיפיי עדיין לא מחובר לבוט.",
    };
  }

  const act = String(action || "").trim().toLowerCase();
  const snapshots = await inspectAllAccounts();
  const chosen = selectBestAccountSnapshot(snapshots);
  if (!chosen) {
    return { ok: false, error: "לא נמצא חשבון ספוטיפיי זמין." };
  }

  const { account } = chosen;
  const targetDevice = chosen.tvDevice || chosen.activeDevice;
  const deviceParam = targetDevice ? `device_id=${encodeURIComponent(targetDevice.id)}` : "";

  if (!targetDevice) {
    const accountNames = snapshots.map((s) => s.account.displayName).join(", ");
    return {
      ok: false,
      error: `אין כרגע מכשיר Spotify פעיל תחת החשבונות המחוברים (${accountNames}). אם הטלוויזיה מנגנת מחשבון אחר במשפחה, יש לחבר גם אותו לבוט.`,
      checkedAccounts: snapshots.map((s) => s.account.displayName),
    };
  }

  if (act === "pause") {
    await spotifyFetch(`/me/player/pause${deviceParam ? `?${deviceParam}` : ""}`, {
      method: "PUT",
      account,
    });
    return {
      ok: true,
      action: "pause",
      account: account.displayName,
      device: targetDevice.name,
    };
  }

  if (act === "play" || act === "resume") {
    await spotifyFetch(`/me/player/play${deviceParam ? `?${deviceParam}` : ""}`, {
      method: "PUT",
      account,
    });
    return {
      ok: true,
      action: "play",
      account: account.displayName,
      device: targetDevice.name,
    };
  }

  if (act === "next" || act === "skip") {
    await spotifyFetch(`/me/player/next${deviceParam ? `?${deviceParam}` : ""}`, {
      method: "POST",
      account,
    });
    return {
      ok: true,
      action: "next",
      account: account.displayName,
      device: targetDevice.name,
    };
  }

  if (act === "previous" || act === "prev") {
    await spotifyFetch(`/me/player/previous${deviceParam ? `?${deviceParam}` : ""}`, {
      method: "POST",
      account,
    });
    return {
      ok: true,
      action: "previous",
      account: account.displayName,
      device: targetDevice.name,
    };
  }

  if (act === "volume") {
    if (volume === null || volume === undefined || !Number.isFinite(Number(volume))) {
      return { ok: false, error: "יש לציין עוצמת שמע בין 0 ל-100." };
    }
    const vol = Math.max(0, Math.min(100, Math.round(Number(volume))));
    await spotifyFetch(
      `/me/player/volume?volume_percent=${vol}${deviceParam ? `&${deviceParam}` : ""}`,
      { method: "PUT", account }
    );
    return {
      ok: true,
      action: "volume",
      volume: vol,
      account: account.displayName,
      device: targetDevice.name,
    };
  }

  if (act === "shuffle_on" || act === "shuffle_off") {
    const state = act === "shuffle_on";
    await spotifyFetch(
      `/me/player/shuffle?state=${state}${deviceParam ? `&${deviceParam}` : ""}`,
      { method: "PUT", account }
    );
    return {
      ok: true,
      action: act,
      shuffle: state,
      account: account.displayName,
      device: targetDevice.name,
    };
  }

  if (act === "queue") {
    let uri = String(spotifyUri || "").trim();
    let queuedItem = null;
    let alternatives = [];
    if (!uri && query) {
      const searchRes = await searchSpotify({ query, type: "track", limit: 10, account });
      if (!searchRes.ok || !searchRes.results?.length) {
        return { ok: false, error: `לא נמצא שיר בשם "${query}" להוספה לתור.` };
      }
      if (confirmIfAmbiguous && searchRes.ambiguous) {
        return {
          ok: true,
          needsChoice: true,
          action: "queue",
          query,
          ambiguityReason: searchRes.ambiguityReason,
          options: searchRes.results.slice(0, 5),
        };
      }
      queuedItem = searchRes.results[0];
      alternatives = searchRes.results.slice(1, 3);
      uri = queuedItem.uri;
    } else if (uri && uri.startsWith("spotify:track:")) {
      const trackId = uri.split(":")[2];
      if (trackId) {
        try {
          const trackRes = await spotifyFetch(`/tracks/${encodeURIComponent(trackId)}`, { account });
          if (trackRes?.data?.id) queuedItem = formatTrackItem(trackRes.data);
        } catch {
          // fallback to URI only
        }
      }
    }
    if (!uri) {
      return { ok: false, error: "יש לציין שם שיר או URI להוספה לתור." };
    }
    await spotifyFetch(
      `/me/player/queue?uri=${encodeURIComponent(uri)}${deviceParam ? `&${deviceParam}` : ""}`,
      { method: "POST", account }
    );
    return {
      ok: true,
      action: "queue",
      queued: queuedItem || { uri },
      alternatives,
      account: account.displayName,
      device: targetDevice.name,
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

  const snapshots = await inspectAllAccounts();
  const chosen = selectBestAccountSnapshot(snapshots);
  const player = chosen?.player || null;
  const item = player?.item || null;

  return {
    ok: true,
    configured: true,
    account: chosen
      ? { id: chosen.account.id, displayName: chosen.account.displayName }
      : null,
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
      : chosen?.tvDevice
        ? {
            id: chosen.tvDevice.id,
            name: chosen.tvDevice.name,
            type: chosen.tvDevice.type,
            volumePercent: chosen.tvDevice.volume_percent,
          }
        : null,
    track: item ? formatTrackItem(item) : null,
    devices: snapshots.flatMap((s) =>
      s.devices.map((d) => ({
        id: d.id,
        name: d.name,
        type: d.type,
        isActive: d.is_active,
        volumePercent: d.volume_percent,
        account: s.account.displayName,
      }))
    ),
    accounts: snapshots.map((s) => ({
      id: s.account.id,
      displayName: s.account.displayName,
      isPlaying: s.isPlaying,
      activeDevice: s.activeDevice?.name || null,
      tvVisible: Boolean(s.tvDevice),
    })),
  };
}
