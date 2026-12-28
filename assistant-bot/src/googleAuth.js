import fs from "node:fs";
import { GoogleAuth, OAuth2Client } from "google-auth-library";

const OAUTH_CLIENT_FILE =
  process.env.GOOGLE_OAUTH_CLIENT_FILE || "/app/secrets/google-oauth-client.json";
const OAUTH_TOKEN_FILE =
  process.env.GOOGLE_OAUTH_TOKEN_FILE || "/app/secrets/google-oauth-token.json";
const SA_FILE =
  process.env.GOOGLE_SERVICE_ACCOUNT_FILE || "/app/secrets/google-sa.json";

export const GOOGLE_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/documents",
  "https://www.googleapis.com/auth/calendar",
];

const SA_SCOPES = [
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/documents",
];

let cachedOAuthClient = null;
let cachedSaAuth = null;
let cachedSaEmail = null;

function readJsonFileSafe(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (err) {
    console.error(`Failed to read JSON file ${filePath}:`, err.message);
    return null;
  }
}

export function loadOAuthConfig() {
  // 1. Direct env vars take precedence if all 3 are provided
  const envClientId = (process.env.GOOGLE_OAUTH_CLIENT_ID || "").trim();
  const envClientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET || "").trim();
  const envRefreshToken = (process.env.GOOGLE_OAUTH_REFRESH_TOKEN || "").trim();
  if (envClientId && envClientSecret && envRefreshToken) {
    return {
      clientId: envClientId,
      clientSecret: envClientSecret,
      refreshToken: envRefreshToken,
      redirectUri: "http://localhost:8765/callback",
      source: "env",
    };
  }

  // 2. Secret files (client JSON from Google Cloud Console + token JSON from setup script)
  const tokenJson = readJsonFileSafe(OAUTH_TOKEN_FILE);
  if (!tokenJson?.refresh_token) return null;

  const clientJson = readJsonFileSafe(OAUTH_CLIENT_FILE);
  const clientBlock = clientJson?.installed || clientJson?.web || clientJson || {};

  const clientId = tokenJson.client_id || clientBlock.client_id || envClientId;
  const clientSecret =
    tokenJson.client_secret || clientBlock.client_secret || envClientSecret;

  if (!clientId || !clientSecret) return null;

  return {
    clientId,
    clientSecret,
    refreshToken: tokenJson.refresh_token,
    redirectUri:
      (Array.isArray(clientBlock.redirect_uris) && clientBlock.redirect_uris[0]) ||
      "http://localhost:8765/callback",
    source: "file",
  };
}

export function isOAuthConfigured() {
  return Boolean(loadOAuthConfig());
}

export function isServiceAccountConfigured() {
  return Boolean(SA_FILE && fs.existsSync(SA_FILE));
}

export function getGoogleAuthMode() {
  if (isOAuthConfigured()) return "oauth2";
  if (isServiceAccountConfigured()) return "service_account";
  return "none";
}

export function isGoogleConfigured() {
  return getGoogleAuthMode() !== "none";
}

export function getServiceAccountEmail() {
  if (cachedSaEmail) return cachedSaEmail;
  const json = readJsonFileSafe(SA_FILE);
  cachedSaEmail = json?.client_email || null;
  return cachedSaEmail;
}

export function resetGoogleAuthCache() {
  cachedOAuthClient = null;
  cachedSaAuth = null;
  cachedSaEmail = null;
}

export async function getGoogleAccessToken() {
  const mode = getGoogleAuthMode();
  if (mode === "none") {
    throw new Error(
      "Google API is not configured. Run the OAuth2 setup script (secrets/google-oauth-token.json) or configure GOOGLE_SERVICE_ACCOUNT_FILE."
    );
  }

  if (mode === "oauth2") {
    if (!cachedOAuthClient) {
      const cfg = loadOAuthConfig();
      cachedOAuthClient = new OAuth2Client(
        cfg.clientId,
        cfg.clientSecret,
        cfg.redirectUri
      );
      cachedOAuthClient.setCredentials({ refresh_token: cfg.refreshToken });
    }
    const tokenRes = await cachedOAuthClient.getAccessToken();
    const token = typeof tokenRes === "string" ? tokenRes : tokenRes?.token;
    if (!token) {
      throw new Error("Failed to obtain Google OAuth2 access token.");
    }
    return token;
  }

  if (!cachedSaAuth) {
    cachedSaAuth = new GoogleAuth({
      keyFile: SA_FILE,
      scopes: SA_SCOPES,
    });
  }
  const client = await cachedSaAuth.getClient();
  const tokenRes = await client.getAccessToken();
  const token = typeof tokenRes === "string" ? tokenRes : tokenRes?.token;
  if (!token) {
    throw new Error("Failed to obtain Google Service Account access token.");
  }
  return token;
}

export async function googleApiRequest(url, options = {}) {
  const token = await getGoogleAccessToken();
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(options.timeoutMs || 15000),
  });

  if (res.status === 204) {
    return {};
  }

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || `HTTP ${res.status}`;
    const err = new Error(`Google API error (${res.status}): ${msg}`);
    err.status = res.status;
    err.details = body?.error;
    throw err;
  }
  return body;
}
