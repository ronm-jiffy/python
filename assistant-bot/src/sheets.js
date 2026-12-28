import {
  getServiceAccountEmail,
  googleApiRequest,
  isGoogleConfigured,
} from "./googleAuth.js";
import {
  createDriveFile,
  getConfiguredShareEmails,
  MIME_SHEET,
  shareFileWithEmails,
} from "./googleDrive.js";

const SHEETS_BASE = "https://sheets.googleapis.com/v4/spreadsheets";

export { getServiceAccountEmail };

export function isSheetsConfigured() {
  return isGoogleConfigured();
}

export function extractSpreadsheetId(input) {
  const clean = (input || "").trim();
  if (!clean) return null;
  const urlMatch = clean.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (urlMatch) return urlMatch[1];
  if (/^[a-zA-Z0-9-_]{20,80}$/.test(clean)) return clean;
  return null;
}

export async function getSpreadsheetInfo(spreadsheetId) {
  const url = `${SHEETS_BASE}/${encodeURIComponent(
    spreadsheetId
  )}?fields=properties.title,sheets.properties(title,sheetId,gridProperties)`;
  const data = await googleApiRequest(url);
  return {
    spreadsheetId,
    title: data.properties?.title || "",
    url: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
    sheets: (data.sheets || []).map((s) => ({
      title: s.properties?.title,
      sheetId: s.properties?.sheetId,
      rows: s.properties?.gridProperties?.rowCount,
      cols: s.properties?.gridProperties?.columnCount,
    })),
  };
}

export async function createSpreadsheet({
  title,
  tabs = [],
  initialRows = null,
  shareWith = [],
} = {}) {
  const cleanTitle = String(title || "").trim();
  if (!cleanTitle) {
    throw new Error("Spreadsheet title cannot be empty.");
  }

  // Create directly inside the project Drive folder (`antigravity/assistant-bot`)
  const created = await createDriveFile({
    name: cleanTitle,
    mimeType: MIME_SHEET,
  });

  const cleanTabs = (Array.isArray(tabs) ? tabs : [])
    .map((t) => String(t || "").trim())
    .filter(Boolean);

  let firstTabName = "Sheet1";
  const info = await getSpreadsheetInfo(created.id);
  const defaultSheet = info.sheets[0];
  if (defaultSheet?.title) {
    firstTabName = defaultSheet.title;
  }

  if (cleanTabs.length > 0) {
    const requests = [];
    if (defaultSheet && cleanTabs[0] !== defaultSheet.title) {
      requests.push({
        updateSheetProperties: {
          properties: {
            sheetId: defaultSheet.sheetId,
            title: cleanTabs[0],
          },
          fields: "title",
        },
      });
    }
    firstTabName = cleanTabs[0];

    for (let i = 1; i < cleanTabs.length; i++) {
      requests.push({
        addSheet: {
          properties: { title: cleanTabs[i] },
        },
      });
    }

    if (requests.length > 0) {
      await googleApiRequest(
        `${SHEETS_BASE}/${encodeURIComponent(created.id)}:batchUpdate`,
        {
          method: "POST",
          body: JSON.stringify({ requests }),
        }
      );
    }
  }

  if (Array.isArray(initialRows) && initialRows.length > 0) {
    await appendSheetRows(created.id, firstTabName, initialRows);
  }

  const emails = [
    ...getConfiguredShareEmails(),
    ...(Array.isArray(shareWith) ? shareWith : []),
  ];
  const shareRes =
    emails.length > 0
      ? await shareFileWithEmails(created.id, emails)
      : { shared: [] };

  return {
    spreadsheetId: created.id,
    title: created.name,
    url: `https://docs.google.com/spreadsheets/d/${created.id}/edit`,
    folderPath: created.folderPath,
    tabs: cleanTabs.length > 0 ? cleanTabs : [firstTabName],
    sharedWith: shareRes.shared,
  };
}

export async function readSheetRange(spreadsheetId, range) {
  const encodedRange = encodeURIComponent(range);
  const url = `${SHEETS_BASE}/${encodeURIComponent(
    spreadsheetId
  )}/values/${encodedRange}`;
  const data = await googleApiRequest(url);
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
  const data = await googleApiRequest(url, {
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
  const data = await googleApiRequest(url, {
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
  const data = await googleApiRequest(url, {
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
