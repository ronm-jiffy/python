import test from "node:test";
import assert from "node:assert/strict";
import { selectToolsForContext } from "../src/gemini.js";
import {
  controlSpotifyPlayback,
  isSpotifyConfigured,
  pickTvSpotifyDevice,
  playSpotifyOnTv,
  resetSpotifyTokenCache,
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
    assert.deepEqual(playRequestBody, { uris: ["spotify:track:track123"] });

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
