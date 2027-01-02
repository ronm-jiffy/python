import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { selectToolsForContext } from "../src/gemini.js";
import {
  assessTrackAmbiguity,
  controlSpotifyPlayback,
  getSpotifyAccounts,
  getSpotifyStatus,
  isSpotifyConfigured,
  pickTvSpotifyDevice,
  playSpotifyOnTv,
  rankSpotifyTracks,
  resetSpotifyTokenCache,
  selectBestAccountSnapshot,
} from "../src/spotify.js";
import { resetSmartMediaUrlCache } from "../src/smartMedia.js";

test("selectToolsForContext routes Hebrew and English song/Spotify prompts to spotify tools", () => {
  const emptyState = { chatId: "test-spotify-routing", history: [] };

  const heSong = selectToolsForContext("תנגן לי את השיר בלה בלה בלה בטלוויזיה", emptyState);
  assert.ok(heSong.activeDomains.has("spotify"));
  assert.ok(heSong.tools.some((t) => t.name === "spotify_play_on_tv"));
  assert.ok(heSong.tools.some((t) => t.name === "spotify_control"));
  assert.ok(heSong.tools.some((t) => t.name === "spotify_status"));

  const heMusic = selectToolsForContext("שים לי שיר של עידן רייכל בספוטיפיי", emptyState);
  assert.ok(heMusic.activeDomains.has("spotify"));
  assert.ok(heMusic.tools.some((t) => t.name === "spotify_play_on_tv"));

  const nextTrack = selectToolsForContext("תעביר לשיר הבא", emptyState);
  assert.ok(nextTrack.activeDomains.has("spotify"));
  assert.ok(nextTrack.tools.some((t) => t.name === "spotify_control"));

  const queueTrack = selectToolsForContext("תוסיף לתור את השיר הללויה", emptyState);
  assert.ok(queueTrack.activeDomains.has("spotify"));
  assert.ok(queueTrack.tools.some((t) => t.name === "spotify_control"));

  const lyricsPrompt = selectToolsForContext("תשים את השיר ששרים בו יש לי חדר משלי", emptyState);
  assert.ok(lyricsPrompt.activeDomains.has("spotify"));
  assert.ok(lyricsPrompt.tools.some((t) => t.name === "spotify_search"));
  assert.ok(lyricsPrompt.tools.some((t) => t.name === "web_search"));

  const enSong = selectToolsForContext("play Bohemian Rhapsody on Spotify", emptyState);
  assert.ok(enSong.activeDomains.has("spotify"));
  assert.ok(enSong.tools.some((t) => t.name === "spotify_play_on_tv"));

  const unrelated = selectToolsForContext("מה מזג האוויר מחר?", emptyState);
  assert.ok(!unrelated.activeDomains.has("spotify"));
  assert.ok(!unrelated.tools.some((t) => t.name === "spotify_play_on_tv"));
});

test("pickTvSpotifyDevice prioritizes Samsung Q80T / TV devices", () => {
  const devices = [
    { id: "phone-1", name: "iPhone", type: "Smartphone", is_active: true },
    { id: "tv-1", name: "[TV] TV Samsung Q80", type: "TV", is_active: false },
    { id: "pc-1", name: "Desktop", type: "Computer", is_active: false },
  ];

  const picked = pickTvSpotifyDevice(devices, "[TV] TV Samsung Q80");
  assert.equal(picked?.id, "tv-1");

  const pickedNoPref = pickTvSpotifyDevice(devices);
  assert.equal(pickedNoPref?.id, "tv-1");

  const genericTv = pickTvSpotifyDevice([
    { id: "phone-1", name: "Pixel", type: "Smartphone" },
    { id: "tv-2", name: "Living Room", type: "TV" },
  ]);
  assert.equal(genericTv?.id, "tv-2");

  assert.equal(pickTvSpotifyDevice([]), null);
});

test("playSpotifyOnTv orchestrates TV wake, Tizen Spotify launch, search, and Spotify Connect playback", async () => {
  const savedEnv = {
    SPOTIFY_CLIENT_ID: process.env.SPOTIFY_CLIENT_ID,
    SPOTIFY_CLIENT_SECRET: process.env.SPOTIFY_CLIENT_SECRET,
    SPOTIFY_REFRESH_TOKEN: process.env.SPOTIFY_REFRESH_TOKEN,
    SMART_MEDIA_URL: process.env.SMART_MEDIA_URL,
  };
  const origFetch = globalThis.fetch;

  process.env.SPOTIFY_CLIENT_ID = "test-client-id";
  process.env.SPOTIFY_CLIENT_SECRET = "test-client-secret";
  process.env.SPOTIFY_REFRESH_TOKEN = "test-refresh-token";
  process.env.SMART_MEDIA_URL = "http://mock-smart-media:8088";
  resetSpotifyTokenCache();
  resetSmartMediaUrlCache();

  let tvOnline = false;
  let spotifyAppLaunched = false;
  let playRequestBody = null;
  let playRequestUrl = "";

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = (opts.method || "GET").toUpperCase();

    // smart-media health
    if (u.endsWith("/api/health")) {
      return new Response(
        JSON.stringify({
          ok: true,
          status: "idle",
          tv: { online: tvOnline, ip: "10.0.1.197", name: "[TV] TV Samsung Q80" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // smart-media MCP tv_power wake
    if (u.endsWith("/mcp") && method === "POST") {
      const body = JSON.parse(opts.body);
      if (body.params?.name === "tv_power" && body.params?.arguments?.action === "wake") {
        tvOnline = true;
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { structuredContent: { woken: true } },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
    }

    // Samsung TV REST API status
    if (u === "http://10.0.1.197:8001/api/v2/") {
      if (!tvOnline) throw new Error("EHOSTUNREACH");
      return new Response(JSON.stringify({ device: { name: "[TV] TV Samsung Q80" } }), {
        status: 200,
      });
    }

    // Samsung TV Spotify app status & launch
    if (u === "http://10.0.1.197:8001/api/v2/applications/3201606009684") {
      if (method === "GET") {
        return new Response(
          JSON.stringify({
            id: "3201606009684",
            running: spotifyAppLaunched,
            visible: spotifyAppLaunched,
          }),
          { status: 200 }
        );
      }
      if (method === "POST") {
        spotifyAppLaunched = true;
        return new Response("", { status: 200 });
      }
    }

    // Spotify OAuth token refresh
    if (u === "https://accounts.spotify.com/api/token") {
      return new Response(
        JSON.stringify({ access_token: "mock-access-token", expires_in: 3600 }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // Spotify search
    if (u.startsWith("https://api.spotify.com/v1/search")) {
      return new Response(
        JSON.stringify({
          tracks: {
            items: [
              {
                id: "track123",
                name: "ממעמקים",
                artists: [{ name: "הפרויקט של עידן רייכל" }],
                album: { name: "ממעמקים" },
                duration_ms: 245000,
                uri: "spotify:track:track123",
                external_urls: { spotify: "https://open.spotify.com/track/track123" },
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // Spotify reusable 1-song playlist for native Autoplay
    if (u.startsWith("https://api.spotify.com/v1/me/playlists") && method === "GET") {
      return new Response(
        JSON.stringify({ items: [{ id: "pl-batyah-tv", name: "Batyah TV" }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    if (u === "https://api.spotify.com/v1/playlists/pl-batyah-tv/items" && method === "PUT") {
      return new Response(JSON.stringify({ snapshot_id: "snap1" }), { status: 200 });
    }
    if (u.startsWith("https://api.spotify.com/v1/me/player/repeat") && method === "PUT") {
      return new Response(null, { status: 204 });
    }

    // Spotify devices
    if (u === "https://api.spotify.com/v1/me/player/devices") {
      return new Response(
        JSON.stringify({
          devices: spotifyAppLaunched
            ? [
                {
                  id: "tv-device-99",
                  name: "[TV] TV Samsung Q80",
                  type: "TV",
                  is_active: false,
                  is_restricted: false,
                  volume_percent: 45,
                },
              ]
            : [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    // Spotify play
    if (u.startsWith("https://api.spotify.com/v1/me/player/play") && method === "PUT") {
      playRequestUrl = u;
      playRequestBody = opts.body ? JSON.parse(opts.body) : null;
      return new Response(null, { status: 204 });
    }

    // Spotify pause
    if (u.startsWith("https://api.spotify.com/v1/me/player/pause") && method === "PUT") {
      return new Response(null, { status: 204 });
    }

    // Spotify add to queue
    if (u.startsWith("https://api.spotify.com/v1/me/player/queue") && method === "POST") {
      return new Response(null, { status: 204 });
    }

    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  try {
    assert.equal(isSpotifyConfigured(), true);

    const res = await playSpotifyOnTv({ query: "עידן רייכל ממעמקים" });
    assert.equal(res.ok, true);
    assert.equal(res.tvWoken, true);
    assert.equal(res.appLaunched, true);
    assert.equal(res.device.id, "tv-device-99");
    assert.equal(res.playing.uri, "spotify:track:track123");
    assert.ok(playRequestUrl.includes("device_id=tv-device-99"));
    assert.deepEqual(playRequestBody, {
      context_uri: "spotify:playlist:pl-batyah-tv",
      offset: { position: 0 },
    });
    assert.equal(res.nativeAutoplay, true);

    const pauseRes = await controlSpotifyPlayback({ action: "pause" });
    assert.equal(pauseRes.ok, true);
    assert.equal(pauseRes.action, "pause");

    const queueRes = await controlSpotifyPlayback({ action: "queue", query: "עידן רייכל ממעמקים" });
    assert.equal(queueRes.ok, true);
    assert.equal(queueRes.action, "queue");
    assert.equal(queueRes.queued.uri, "spotify:track:track123");
  } finally {
    globalThis.fetch = origFetch;
    resetSpotifyTokenCache();
    resetSmartMediaUrlCache();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("multi-account Duo auto-detects which user is currently playing on the Samsung TV", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "spotify-duo-test-"));
  const accountsFile = path.join(tmpDir, "spotify-accounts.json");
  const missingLegacyFile = path.join(tmpDir, "nonexistent-legacy.json");

  fs.writeFileSync(
    accountsFile,
    JSON.stringify({
      type: "spotify_accounts",
      accounts: [
        {
          id: "ron",
          display_name: "Ron",
          client_id: "cid",
          client_secret: "csec",
          refresh_token: "rt-ron",
        },
        {
          id: "partner",
          display_name: "Partner",
          client_id: "cid",
          client_secret: "csec",
          refresh_token: "rt-partner",
        },
      ],
    }),
    "utf8"
  );

  const savedEnv = {
    SPOTIFY_ACCOUNTS_FILE: process.env.SPOTIFY_ACCOUNTS_FILE,
    SPOTIFY_OAUTH_TOKEN_FILE: process.env.SPOTIFY_OAUTH_TOKEN_FILE,
    SPOTIFY_REFRESH_TOKEN: process.env.SPOTIFY_REFRESH_TOKEN,
  };
  const origFetch = globalThis.fetch;

  process.env.SPOTIFY_ACCOUNTS_FILE = accountsFile;
  process.env.SPOTIFY_OAUTH_TOKEN_FILE = missingLegacyFile;
  delete process.env.SPOTIFY_REFRESH_TOKEN;
  resetSpotifyTokenCache();

  let queuedToken = null;
  let queuedUrl = "";

  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = (opts.method || "GET").toUpperCase();
    const auth = opts.headers?.Authorization || "";

    if (u === "https://accounts.spotify.com/api/token") {
      const bodyStr = String(opts.body || "");
      const token = bodyStr.includes("rt-partner") ? "tok-partner" : "tok-ron";
      return new Response(JSON.stringify({ access_token: token, expires_in: 3600 }), {
        status: 200,
      });
    }

    if (u === "https://api.spotify.com/v1/me/player/devices") {
      if (auth === "Bearer tok-partner") {
        return new Response(
          JSON.stringify({
            devices: [
              {
                id: "tv-q80",
                name: "[TV] TV Samsung Q80",
                type: "TV",
                is_active: true,
                is_restricted: false,
                volume_percent: 55,
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ devices: [] }), { status: 200 });
    }

    if (u === "https://api.spotify.com/v1/me/player") {
      if (auth === "Bearer tok-partner") {
        return new Response(
          JSON.stringify({
            is_playing: true,
            progress_ms: 42000,
            device: {
              id: "tv-q80",
              name: "[TV] TV Samsung Q80",
              type: "TV",
              volume_percent: 55,
            },
            item: {
              id: "now1",
              name: "שיר מתנגן",
              artists: [{ name: "אמן כלשהו" }],
              album: { name: "אלבום" },
              duration_ms: 200000,
              uri: "spotify:track:now1",
            },
          }),
          { status: 200 }
        );
      }
      return new Response(null, { status: 204 });
    }

    if (u.startsWith("https://api.spotify.com/v1/search")) {
      return new Response(
        JSON.stringify({
          tracks: {
            items: [
              {
                id: "peled1",
                name: "מה אני נראה לך",
                artists: [{ name: "Peled" }],
                album: { name: "סבבה 5" },
                duration_ms: 195000,
                uri: "spotify:track:peled1",
              },
            ],
          },
        }),
        { status: 200 }
      );
    }

    if (u.startsWith("https://api.spotify.com/v1/me/player/queue") && method === "POST") {
      queuedToken = auth;
      queuedUrl = u;
      return new Response(null, { status: 204 });
    }

    throw new Error(`Unexpected fetch: ${method} ${u}`);
  };

  try {
    const accounts = getSpotifyAccounts();
    assert.equal(accounts.length, 2);

    const status = await getSpotifyStatus();
    assert.equal(status.ok, true);
    assert.equal(status.account.displayName, "Partner");
    assert.equal(status.isPlaying, true);
    assert.equal(status.track.name, "שיר מתנגן");
    assert.equal(status.accounts.length, 2);

    const qRes = await controlSpotifyPlayback({
      action: "queue",
      query: "מה אני נראה לך פלד",
    });
    assert.equal(qRes.ok, true);
    assert.equal(qRes.account, "Partner");
    assert.equal(queuedToken, "Bearer tok-partner");
    assert.ok(queuedUrl.includes("device_id=tv-q80"));
    assert.equal(qRes.queued.uri, "spotify:track:peled1");

    const best = selectBestAccountSnapshot([
      { account: { id: "a" }, isPlayingOnTv: false, tvDevice: null, isPlaying: false },
      { account: { id: "b" }, isPlayingOnTv: true, tvDevice: { id: "tv" }, isPlaying: true },
    ]);
    assert.equal(best.account.id, "b");
  } finally {
    globalThis.fetch = origFetch;
    resetSpotifyTokenCache();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("rankSpotifyTracks demotes Karaoke/Live variants and assessTrackAmbiguity detects multi-artist ties", () => {
  const tracks = [
    {
      id: "k1",
      name: "Hello (Karaoke Version)",
      artists: "Karaoke Band",
      primaryArtist: "Karaoke Band",
      popularity: 60,
      uri: "spotify:track:k1",
    },
    {
      id: "a1",
      name: "Hello",
      artists: "Adele",
      primaryArtist: "Adele",
      popularity: 85,
      uri: "spotify:track:a1",
    },
    {
      id: "l1",
      name: "Hello",
      artists: "Lionel Richie",
      primaryArtist: "Lionel Richie",
      popularity: 80,
      uri: "spotify:track:l1",
    },
  ];

  // Without artist name -> Adele #1, Lionel Richie #2 (Karaoke demoted!), flagged as ambiguous
  const rankedGeneric = rankSpotifyTracks(tracks, "Hello");
  assert.equal(rankedGeneric[0].id, "a1");
  assert.equal(rankedGeneric[1].id, "l1");
  assert.equal(rankedGeneric[2].id, "k1");
  assert.equal(assessTrackAmbiguity(rankedGeneric, "Hello").ambiguous, true);

  // With artist name -> clear winner, NOT ambiguous
  const rankedSpecific = rankSpotifyTracks(tracks, "Hello Lionel Richie");
  assert.equal(rankedSpecific[0].id, "l1");
  assert.equal(assessTrackAmbiguity(rankedSpecific, "Hello Lionel Richie").ambiguous, false);
});
