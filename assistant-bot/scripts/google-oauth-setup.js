#!/usr/bin/env node
/**
 * One-time interactive Google OAuth2 setup script for assistant-bot.
 *
 * Works smoothly both locally AND on a headless SSH server (like batyah-server):
 *   1. Place your Google Cloud OAuth Desktop Client JSON at:
 *      secrets/google-oauth-client.json
 *   2. Run inside the container (or with node):
 *      docker run --rm -it --user "$(id -u):$(id -g)" -v ./secrets:/app/secrets assistant-bot-assistant-bot node scripts/google-oauth-setup.js
 *   3. Open the printed URL in your browser, approve access, then copy the
 *      redirected URL (http://localhost:8765/callback?code=...) from your browser's
 *      address bar and paste it into the terminal.
 *   4. Saves secrets/google-oauth-token.json (chmod 600) with refresh_token.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { OAuth2Client } from "google-auth-library";
import { GOOGLE_OAUTH_SCOPES } from "../src/googleAuth.js";

const CLIENT_FILE =
  process.env.GOOGLE_OAUTH_CLIENT_FILE ||
  path.resolve("secrets/google-oauth-client.json");
const TOKEN_FILE =
  process.env.GOOGLE_OAUTH_TOKEN_FILE ||
  path.resolve("secrets/google-oauth-token.json");
const REDIRECT_URI = "http://localhost:8765/callback";

async function main() {
  if (!fs.existsSync(CLIENT_FILE)) {
    console.error(`Error: OAuth client file not found at:\n  ${CLIENT_FILE}`);
    console.error(
      "\nDownload your Desktop App OAuth2 Client JSON from Google Cloud Console\n" +
        "(APIs & Services -> Credentials -> Create Credentials -> OAuth client ID -> Desktop app)\n" +
        "and save it as secrets/google-oauth-client.json"
    );
    process.exit(1);
  }

  const rawClient = JSON.parse(fs.readFileSync(CLIENT_FILE, "utf8"));
  const cfg = rawClient.installed || rawClient.web || rawClient;
  if (!cfg.client_id || !cfg.client_secret) {
    console.error("Error: Invalid OAuth client JSON (missing client_id/client_secret).");
    process.exit(1);
  }

  const oauth2Client = new OAuth2Client(
    cfg.client_id,
    cfg.client_secret,
    REDIRECT_URI
  );

  const authUrl = oauth2Client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: GOOGLE_OAUTH_SCOPES,
  });

  if (process.argv.includes("--print-url")) {
    console.log(authUrl);
    return;
  }

  let pasted = "";
  const exchangeIdx = process.argv.indexOf("--exchange");
  if (exchangeIdx !== -1 && process.argv[exchangeIdx + 1]) {
    pasted = process.argv[exchangeIdx + 1].trim();
  } else {
    console.log("\n=== Google OAuth2 Setup for assistant-bot ===\n");
    console.log("1. Open this URL in your browser and approve access:\n");
    console.log(authUrl);
    console.log(
      "\n2. After clicking Allow, your browser will redirect to http://localhost:8765/callback?code=...\n" +
        "   (It is normal for the browser to show 'This site can't be reached' on a remote server.)\n" +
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

  console.log("\nExchanging authorization code for tokens...");
  const { tokens } = await oauth2Client.getToken(code);
  if (!tokens.refresh_token) {
    console.error(
      "Error: Google did not return a refresh_token. Revoke previous app access at " +
        "https://myaccount.google.com/permissions and run this script again."
    );
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  const payload = {
    type: "authorized_user",
    client_id: cfg.client_id,
    client_secret: cfg.client_secret,
    refresh_token: tokens.refresh_token,
    scopes: GOOGLE_OAUTH_SCOPES,
    created_at: new Date().toISOString(),
  };

  // Use 0644 so the container's `node` user (uid 1000) can read it when mounted :ro
  fs.writeFileSync(TOKEN_FILE, JSON.stringify(payload, null, 2), {
    encoding: "utf8",
    mode: 0o644,
  });
  try {
    fs.chmodSync(TOKEN_FILE, 0o644);
  } catch {
    // ignore on Windows
  }

  console.log(`\n✅ Success! OAuth2 refresh token saved to:\n  ${TOKEN_FILE}`);
  console.log("Restart assistant-bot so it picks up OAuth2 immediately.");
}

main().catch((err) => {
  console.error("OAuth2 setup failed:", err.message);
  process.exit(1);
});
