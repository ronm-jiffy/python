import { googleApiRequest } from "./googleAuth.js";

const DRIVE_BASE = "https://www.googleapis.com/drive/v3";

export const MIME_FOLDER = "application/vnd.google-apps.folder";
export const MIME_SHEET = "application/vnd.google-apps.spreadsheet";
export const MIME_DOC = "application/vnd.google-apps.document";

export const DRIVE_ROOT_FOLDER =
  (process.env.GOOGLE_DRIVE_ROOT_FOLDER || "antigravity").trim() || "antigravity";
export const DRIVE_PROJECT_FOLDER =
  (process.env.GOOGLE_DRIVE_PROJECT_FOLDER || "assistant-bot").trim() ||
  "assistant-bot";

let cachedProjectFolderId = null;

export function getProjectFolderDisplayPath() {
  if ((process.env.GOOGLE_DRIVE_FOLDER_ID || "").trim()) {
    return `${DRIVE_ROOT_FOLDER}/${DRIVE_PROJECT_FOLDER}`;
  }
  return `${DRIVE_ROOT_FOLDER}/${DRIVE_PROJECT_FOLDER}`;
}

export function getConfiguredShareEmails() {
  return (process.env.GOOGLE_SHARE_EMAILS || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.includes("@"));
}

function escapeDriveQueryValue(val) {
  return String(val || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

async function findFolderByName(name, parentId = null) {
  const escaped = escapeDriveQueryValue(name);
  const parentClause = parentId
    ? ` and '${escapeDriveQueryValue(parentId)}' in parents`
    : " and 'root' in parents";
  const q = `mimeType = '${MIME_FOLDER}' and name = '${escaped}' and trashed = false${parentClause}`;
  const url = `${DRIVE_BASE}/files?q=${encodeURIComponent(
    q
  )}&fields=files(id,name)&pageSize=5`;

  const data = await googleApiRequest(url);
  const files = Array.isArray(data.files) ? data.files : [];
  return files[0] || null;
}

async function createFolder(name, parentId = null) {
  const metadata = {
    name,
    mimeType: MIME_FOLDER,
    ...(parentId ? { parents: [parentId] } : {}),
  };
  return googleApiRequest(`${DRIVE_BASE}/files?fields=id,name`, {
    method: "POST",
    body: JSON.stringify(metadata),
  });
}

async function findOrCreateFolder(name, parentId = null) {
  const existing = await findFolderByName(name, parentId);
  if (existing?.id) return existing.id;
  const created = await createFolder(name, parentId);
  return created.id;
}

/**
 * Ensures the target Drive folder hierarchy (`antigravity/assistant-bot` by default)
 * exists in the user's Drive and returns its folder ID (cached in memory).
 */
export async function ensureProjectFolder() {
  const explicitId = (process.env.GOOGLE_DRIVE_FOLDER_ID || "").trim();
  if (explicitId) return explicitId;

  if (cachedProjectFolderId) return cachedProjectFolderId;

  const rootId = await findOrCreateFolder(DRIVE_ROOT_FOLDER, null);
  const projectId = await findOrCreateFolder(DRIVE_PROJECT_FOLDER, rootId);
  cachedProjectFolderId = projectId;
  return projectId;
}

export function resetDriveFolderCache() {
  cachedProjectFolderId = null;
}

/**
 * Creates a new Google Workspace file (Sheet or Doc) directly inside the
 * project Drive folder (`antigravity/assistant-bot`).
 */
export async function createDriveFile({ name, mimeType, folderId = null }) {
  const cleanName = String(name || "").trim();
  if (!cleanName) {
    throw new Error("File name cannot be empty.");
  }

  const targetFolderId = folderId || (await ensureProjectFolder());
  const data = await googleApiRequest(
    `${DRIVE_BASE}/files?fields=id,name,mimeType,webViewLink`,
    {
      method: "POST",
      body: JSON.stringify({
        name: cleanName,
        mimeType,
        parents: [targetFolderId],
      }),
    }
  );

  return {
    id: data.id,
    name: data.name || cleanName,
    mimeType: data.mimeType || mimeType,
    url:
      data.webViewLink ||
      (mimeType === MIME_SHEET
        ? `https://docs.google.com/spreadsheets/d/${data.id}`
        : `https://docs.google.com/document/d/${data.id}`),
    folderId: targetFolderId,
    folderPath: getProjectFolderDisplayPath(),
  };
}

/**
 * Shares a Drive file with one or more email addresses (non-fatal per email).
 */
export async function shareFileWithEmails(fileId, emails = [], role = "writer") {
  const unique = [
    ...new Set(
      emails
        .map((e) => String(e || "").trim().toLowerCase())
        .filter((e) => e.includes("@"))
    ),
  ];

  const shared = [];
  const errors = [];

  for (const email of unique) {
    try {
      await googleApiRequest(
        `${DRIVE_BASE}/files/${encodeURIComponent(fileId)}/permissions?sendNotificationEmail=false`,
        {
          method: "POST",
          body: JSON.stringify({
            type: "user",
            role,
            emailAddress: email,
          }),
        }
      );
      shared.push(email);
    } catch (err) {
      errors.push({ email, error: err.message });
    }
  }

  return { shared, errors };
}

/**
 * Lists Docs and Sheets stored inside the project folder (`antigravity/assistant-bot`).
 */
export async function listProjectFiles({ type = "all", query = "", limit = 25 } = {}) {
  const folderId = await ensureProjectFolder();
  const clauses = [
    `'${escapeDriveQueryValue(folderId)}' in parents`,
    "trashed = false",
  ];

  if (type === "sheet" || type === "sheets") {
    clauses.push(`mimeType = '${MIME_SHEET}'`);
  } else if (type === "doc" || type === "docs") {
    clauses.push(`mimeType = '${MIME_DOC}'`);
  } else {
    clauses.push(`(mimeType = '${MIME_SHEET}' or mimeType = '${MIME_DOC}')`);
  }

  const cleanQuery = String(query || "").trim();
  if (cleanQuery) {
    clauses.push(`name contains '${escapeDriveQueryValue(cleanQuery)}'`);
  }

  const pageSize = Math.min(50, Math.max(1, Number(limit) || 25));
  const url = `${DRIVE_BASE}/files?q=${encodeURIComponent(
    clauses.join(" and ")
  )}&orderBy=modifiedTime%20desc&pageSize=${pageSize}&fields=files(id,name,mimeType,webViewLink,modifiedTime)`;

  const data = await googleApiRequest(url);
  const files = (Array.isArray(data.files) ? data.files : []).map((f) => ({
    id: f.id,
    name: f.name,
    type: f.mimeType === MIME_SHEET ? "sheet" : f.mimeType === MIME_DOC ? "doc" : f.mimeType,
    url: f.webViewLink,
    modifiedTime: f.modifiedTime,
  }));

  return {
    folderPath: getProjectFolderDisplayPath(),
    folderId,
    count: files.length,
    files,
  };
}
