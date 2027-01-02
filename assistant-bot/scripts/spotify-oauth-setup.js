#!/usr/bin/env node
/**
 * Interactive Spotify OAuth2 setup script for assistant-bot (supports Duo / multiple accounts!).
 *
 * Works smoothly both locally AND on a headless SSH server (like batyah-server):
 *   1. Create an app at https://developer.spotify.com/dashboard
 *      - Add Redirect URI: http://127.0.0.1:8888/callback
 *      - Enable "Web API"
 *      - For a 2nd Duo/Family account: in Spotify Developer Dashboard -> Settings -> User Management,
 *        add the 2nd user's Spotify email so they can authorize the same app!
 *   2. Put SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET in .env (or pass as env vars)
 *   3. Run once per Spotify account (it merges into secrets/spotify-accounts.json without overwriting):
 *      docker run --rm -it --user "$(id -u):$(id -g)" --env-file .env -v ./secrets:/app/secrets assistant-bot-assistant-bot node scripts/spotify-oauth-setup.js
 *   4. Open the printed URL in your browser (logged into that Spotify account), approve access,
 *      copy the redirected URL (http://127.0.0.1:8888/callback?code=...) and paste it below.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import "dotenv/config";
import { SPOTIFY_SCOPES } from "../src/spotify.js";

const REDIRECT_URI =
  (process.env.SPOTIFY_REDIRECT_URI || "").trim() || "http://127.0.0.1:8888/callback";
const LEGACY_TOKEN_FILE =
  (process.env.SPOTIFY_OAUTH_TOKEN_FILE || "").trim() ||
  path.resolve("secrets/spotify-oauth-token.json");
const ACCOUNTS_FILE =
  (process.env.SPOTIFY_ACCOUNTS_FILE || "").trim() ||
  path.join(path.dirname(LEGACY_TOKEN_FILE), "spotify-accounts.json");

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const existingLegacy = readJsonSafe(LEGACY_TOKEN_FILE);
  const existingMulti = readJsonSafe(ACCOUNTS_FILE);
  const existingAccounts = Array.isArray(existingMulti?.accounts)
    ? [...existingMulti.accounts]
    : [];

  // Preserve any legacy single-account token when migrating to multi-account file
  if (existingLegacy?.refresh_token) {
    const alreadyInMulti = existingAccounts.some(
      (a) => a.refresh_token === existingLegacy.refresh_token
    );
    if (!alreadyInMulti) {
      existingAccounts.push({
        id: existingLegacy.id || "primary",
        display_name: existingLegacy.display_name || "Primary Account",
        client_id: existingLegacy.client_id,
        client_secret: existingLegacy.client_secret,
        refresh_token: existingLegacy.refresh_token,
        scopes: existingLegacy.scopes || SPOTIFY_SCOPES,
        created_at: existingLegacy.created_at || new Date().toISOString(),
      });
    }
  }

  let clientId = (
    process.env.SPOTIFY_CLIENT_ID ||
    existingAccounts[0]?.client_id ||
    existingLegacy?.client_id ||
    ""
  ).trim();
  let clientSecret = (
    process.env.SPOTIFY_CLIENT_SECRET ||
    existingAccounts[0]?.client_secret ||
    existingLegacy?.client_secret ||
    ""
  ).trim();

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
    console.log("\n=== Spotify OAuth2 Setup for assistant-bot (Duo / Multi-Account) ===\n");
    if (existingAccounts.length > 0) {
      console.log(
        `Currently saved accounts (${existingAccounts.length}): ${existingAccounts
          .map((a) => a.display_name || a.id)
          .join(", ")}\n`
      );
    }
    console.log(`Make sure this exact Redirect URI is added in your Spotify Developer App:\n  ${REDIRECT_URI}\n`);
    console.log("1. Open this URL in your browser (logged into the Spotify account you want to add):\n");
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

  // Fetch Spotify user profile so we label each Duo account automatically
  let userId = `user-${existingAccounts.length + 1}`;
  let displayName = userId;
  try {
    const meRes = await fetch("https://api.spotify.com/v1/me", {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    });
    if (meRes.ok) {
      const me = await meRes.json();
      if (me?.id) userId = String(me.id);
      if (me?.display_name) displayName = String(me.display_name);
    }
  } catch {
    // fallback to generic label
  }

  const newEntry = {
    id: userId,
    display_name: displayName,
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: tokens.refresh_token,
    scopes: SPOTIFY_SCOPES,
    redirect_uri: REDIRECT_URI,
    updated_at: new Date().toISOString(),
  };

  const idx = existingAccounts.findIndex(
    (a) => a.id === userId || a.refresh_token === tokens.refresh_token
  );
  if (idx !== -1) {
    existingAccounts[idx] = { ...existingAccounts[idx], ...newEntry };
  } else {
    existingAccounts.push(newEntry);
  }

  fs.mkdirSync(path.dirname(ACCOUNTS_FILE), { recursive: true });
  const multiPayload = {
    type: "spotify_accounts",
    accounts: existingAccounts,
    updated_at: new Date().toISOString(),
  };
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(multiPayload, null, 2), {
    encoding: "utf8",
    mode: 0o644,
  });
  try {
    fs.chmodSync(ACCOUNTS_FILE, 0o644);
  } catch {
    // ignore on Windows
  }

  console.log(`\n✅ Success! Saved Spotify account "${displayName}" (${userId}) to:\n  ${ACCOUNTS_FILE}`);
  console.log(
    `Total connected Spotify accounts: ${existingAccounts.length} (${existingAccounts
      .map((a) => a.display_name || a.id)
      .join(", ")})`
  );
  console.log("Restart assistant-bot (docker compose restart assistant-bot) to activate.");
}

main().catch((err) => {
  console.error("Spotify OAuth2 setup failed:", err.message);
  process.exit(1);
});
