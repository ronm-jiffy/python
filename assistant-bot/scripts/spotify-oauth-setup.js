#!/usr/bin/env node
/**
 * One-time interactive Spotify OAuth2 setup script for assistant-bot.
 *
 * Works smoothly both locally AND on a headless SSH server (like batyah-server):
 *   1. Create an app at https://developer.spotify.com/dashboard
 *      - Add Redirect URI: http://127.0.0.1:8888/callback
 *      - Enable "Web API"
 *   2. Put SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env (or pass as env vars)
 *   3. Run:
 *      node scripts/spotify-oauth-setup.js
 *      (or inside Docker:
 *       docker run --rm -it --env-file .env -v ./secrets:/app/secrets assistant-bot-assistant-bot node scripts/spotify-oauth-setup.js)
 *   4. Open the printed URL in your browser, approve access, then copy the
 *      redirected URL (http://127.0.0.1:8888/callback?code=...) and paste it below.
 *   5. Saves secrets/spotify-oauth-token.json (chmod 644) with refresh_token.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import "dotenv/config";
import { SPOTIFY_SCOPES } from "../src/spotify.js";

const REDIRECT_URI =
  (process.env.SPOTIFY_REDIRECT_URI || "").trim() || "http://127.0.0.1:8888/callback";
const TOKEN_FILE =
  (process.env.SPOTIFY_OAUTH_TOKEN_FILE || "").trim() ||
  path.resolve("secrets/spotify-oauth-token.json");

async function main() {
  let clientId = (process.env.SPOTIFY_CLIENT_ID || "").trim();
  let clientSecret = (process.env.SPOTIFY_CLIENT_SECRET || "").trim();

  if (!clientId || !clientSecret) {
    const rl = readline.createInterface({ input, output });
    if (!clientId) {
      clientId = (await rl.question("Enter Spotify Client ID: ")).trim();
    }
    if (!clientSecret) {
      clientSecret = (await rl.question("Enter Spotify Client Secret: ")).trim();
    }
    rl.close();
  }

  if (!clientId || !clientSecret) {
    console.error("Error: SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET are required.");
    process.exit(1);
  }

  const authParams = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SPOTIFY_SCOPES.join(" "),
    show_dialog: "true",
  });
  const authUrl = `https://accounts.spotify.com/authorize?${authParams.toString()}`;

  if (process.argv.includes("--print-url")) {
    console.log(authUrl);
    return;
  }

  let pasted = "";
  const exchangeIdx = process.argv.indexOf("--exchange");
  if (exchangeIdx !== -1 && process.argv[exchangeIdx + 1]) {
    pasted = process.argv[exchangeIdx + 1].trim();
  } else {
    console.log("\n=== Spotify OAuth2 Setup for assistant-bot ===\n");
    console.log(`Make sure this exact Redirect URI is added in your Spotify Developer App:\n  ${REDIRECT_URI}\n`);
    console.log("1. Open this URL in your browser and approve access:\n");
    console.log(authUrl);
    console.log(
      `\n2. After clicking Agree, your browser will redirect to ${REDIRECT_URI}?code=...\n` +
        "   (It is normal for the browser to show 'This site can't be reached'.)\n" +
        "3. Copy the FULL URL from your browser address bar (or just the `code` value) and paste it below.\n"
    );

    const rl = readline.createInterface({ input, output });
    pasted = (await rl.question("Paste redirected URL or code: ")).trim();
    rl.close();
  }

  let code = pasted;
  if (pasted.startsWith("http://") || pasted.startsWith("https://")) {
    const parsed = new URL(pasted);
    code = parsed.searchParams.get("code") || "";
  }

  if (!code) {
    console.error("Error: Could not extract authorization code from input.");
    process.exit(1);
  }

  console.log("\nExchanging authorization code for Spotify tokens...");
  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  const tokenRes = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: {
      Authorization: `Basic ${basicAuth}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT_URI,
    }).toString(),
  });

  const tokens = await tokenRes.json().catch(() => ({}));
  if (!tokenRes.ok || !tokens.refresh_token) {
    console.error(
      "Error: Spotify token exchange failed:",
      tokens.error_description || tokens.error || `HTTP ${tokenRes.status}`
    );
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  const payload = {
    type: "spotify_oauth",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: tokens.refresh_token,
    scopes: SPOTIFY_SCOPES,
    redirect_uri: REDIRECT_URI,
    created_at: new Date().toISOString(),
  };

  fs.writeFileSync(TOKEN_FILE, JSON.stringify(payload, null, 2), {
    encoding: "utf8",
    mode: 0o644,
  });
  try {
    fs.chmodSync(TOKEN_FILE, 0o644);
  } catch {
    // ignore on Windows
  }

  console.log(`\n✅ Success! Spotify OAuth2 refresh token saved to:\n  ${TOKEN_FILE}`);
  console.log("Restart assistant-bot (docker compose restart assistant-bot) to activate Spotify.");
}

main().catch((err) => {
  console.error("Spotify OAuth2 setup failed:", err.message);
  process.exit(1);
});
