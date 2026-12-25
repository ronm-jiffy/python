import fs from "node:fs";
import { GoogleAuth } from "google-auth-library";

const SA_FILE =
  process.env.GOOGLE_SERVICE_ACCOUNT_FILE || "/app/secrets/google-sa.json";
const SHEETS_SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const SHEETS_BASE = "https://sheets.googleapis.com/v4/spreadsheets";

let authClient = null;
let cachedEmail = null;

export function isSheetsConfigured() {
  return fs.existsSync(SA_FILE);
}

export function getServiceAccountEmail() {
  if (cachedEmail) return cachedEmail;
  if (!isSheetsConfigured()) return null;
  try {
    const json = JSON.parse(fs.readFileSync(SA_FILE, "utf8"));
    cachedEmail = json.client_email || null;
    return cachedEmail;
  } catch {
    return null;
  }
}

export function extractSpreadsheetId(input) {
  const clean = (input || "").trim();
  if (!clean) return null;
  const urlMatch = clean.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (urlMatch) return urlMatch[1];
  if (/^[a-zA-Z0-9-_]{20,80}$/.test(clean)) return clean;
  return null;
}

async function getAccessToken() {
  if (!isSheetsConfigured()) {
    throw new Error(
      "Google Sheets Service Account file is not configured on the server."
    );
  }
  if (!authClient) {
    authClient = new GoogleAuth({
      keyFile: SA_FILE,
      scopes: [SHEETS_SCOPE],
    });
  }
  const client = await authClient.getClient();
  const tokenRes = await client.getAccessToken();
  const token = typeof tokenRes === "string" ? tokenRes : tokenRes?.token;
  if (!token) {
    throw new Error("Failed to obtain Google Sheets access token.");
  }
  return token;
}

async function sheetsRequest(url, options = {}) {
  const token = await getAccessToken();
  const res = await fetch(url, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
    signal: AbortSignal.timeout(12000),
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = body?.error?.message || `HTTP ${res.status}`;
    throw new Error(`Google Sheets API error: ${msg}`);
  }
  return body;
}

export async function getSpreadsheetInfo(spreadsheetId) {
  const url = `${SHEETS_BASE}/${encodeURIComponent(
    spreadsheetId
  )}?fields=properties.title,sheets.properties(title,sheetId,gridProperties)`;
  const data = await sheetsRequest(url);
  return {
    title: data.properties?.title || "",
    sheets: (data.sheets || []).map((s) => ({
      title: s.properties?.title,
      rows: s.properties?.gridProperties?.rowCount,
      cols: s.properties?.gridProperties?.columnCount,
    })),
  };
}

export async function readSheetRange(spreadsheetId, range) {
  const encodedRange = encodeURIComponent(range);
  const url = `${SHEETS_BASE}/${encodeURIComponent(
    spreadsheetId
  )}/values/${encodedRange}`;
  const data = await sheetsRequest(url);
  return {
    range: data.range,
    values: data.values || [],
  };
}

export async function appendSheetRows(spreadsheetId, sheetNameOrRange, rows) {
  const encodedRange = encodeURIComponent(sheetNameOrRange);
  const url = `${SHEETS_BASE}/${encodeURIComponent(
    spreadsheetId
  )}/values/${encodedRange}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;
  const data = await sheetsRequest(url, {
    method: "POST",
    body: JSON.stringify({ values: rows }),
  });
  return {
    updatedRange: data.updates?.updatedRange,
    updatedRows: data.updates?.updatedRows,
  };
}

export async function updateSheetRange(spreadsheetId, range, values) {
  const encodedRange = encodeURIComponent(range);
  const url = `${SHEETS_BASE}/${encodeURIComponent(
    spreadsheetId
  )}/values/${encodedRange}?valueInputOption=USER_ENTERED`;
  const data = await sheetsRequest(url, {
    method: "PUT",
    body: JSON.stringify({ values }),
  });
  return {
    updatedRange: data.updatedRange,
    updatedRows: data.updatedRows,
    updatedCells: data.updatedCells,
  };
}

export async function addSheetTab(spreadsheetId, title) {
  const cleanTitle = String(title || "").trim();
  if (!cleanTitle) {
    throw new Error("Tab title cannot be empty.");
  }
  const url = `${SHEETS_BASE}/${encodeURIComponent(spreadsheetId)}:batchUpdate`;
  const data = await sheetsRequest(url, {
    method: "POST",
    body: JSON.stringify({
      requests: [
        {
          addSheet: {
            properties: {
              title: cleanTitle,
            },
          },
        },
      ],
    }),
  });
  const added = data.replies?.[0]?.addSheet?.properties;
  return {
    sheetId: added?.sheetId,
    title: added?.title || cleanTitle,
  };
}
