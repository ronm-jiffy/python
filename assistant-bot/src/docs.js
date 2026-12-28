import { googleApiRequest, isGoogleConfigured } from "./googleAuth.js";
import {
  createDriveFile,
  getConfiguredShareEmails,
  MIME_DOC,
  shareFileWithEmails,
} from "./googleDrive.js";

const DOCS_BASE = "https://docs.googleapis.com/v1/documents";

export function isDocsConfigured() {
  return isGoogleConfigured();
}

export function extractDocId(input) {
  const clean = (input || "").trim();
  if (!clean) return null;
  const urlMatch = clean.match(/\/document\/d\/([a-zA-Z0-9-_]+)/);
  if (urlMatch) return urlMatch[1];
  if (/^[a-zA-Z0-9-_]{20,80}$/.test(clean)) return clean;
  return null;
}

export function extractDocPlainText(docJson) {
  const body = docJson?.body?.content;
  if (!Array.isArray(body)) return "";

  const parts = [];

  const readParagraph = (paragraph) => {
    const elems = paragraph?.elements;
    if (!Array.isArray(elems)) return "";
    let line = "";
    for (const el of elems) {
      if (el.textRun?.content) {
        line += el.textRun.content;
      }
    }
    return line;
  };

  for (const item of body) {
    if (item.paragraph) {
      parts.push(readParagraph(item.paragraph));
    } else if (item.table && Array.isArray(item.table.tableRows)) {
      for (const row of item.table.tableRows) {
        const cellTexts = (row.tableCells || []).map((cell) =>
          (cell.content || [])
            .map((c) => (c.paragraph ? readParagraph(c.paragraph).trim() : ""))
            .filter(Boolean)
            .join(" ")
        );
        parts.push(`${cellTexts.join(" | ")}\n`);
      }
    }
  }

  return parts.join("").replace(/\n{3,}/g, "\n\n").trim();
}

export async function getDocumentInfo(documentId) {
  const url = `${DOCS_BASE}/${encodeURIComponent(documentId)}?fields=documentId,title`;
  const data = await googleApiRequest(url);
  return {
    documentId: data.documentId || documentId,
    title: data.title || "",
    url: `https://docs.google.com/document/d/${documentId}/edit`,
  };
}

export async function readDocument(documentId, { maxChars = 25000 } = {}) {
  const url = `${DOCS_BASE}/${encodeURIComponent(documentId)}`;
  const data = await googleApiRequest(url);
  const fullText = extractDocPlainText(data);
  const safeLimit = Math.min(40000, Math.max(500, Number(maxChars) || 25000));
  const truncated = fullText.length > safeLimit;

  return {
    documentId: data.documentId || documentId,
    title: data.title || "",
    url: `https://docs.google.com/document/d/${documentId}/edit`,
    totalChars: fullText.length,
    truncated,
    content: truncated
      ? `${fullText.slice(0, safeLimit)}\n...[truncated]`
      : fullText,
  };
}

export async function createDocument({
  title,
  initialContent = "",
  shareWith = [],
} = {}) {
  const cleanTitle = String(title || "").trim();
  if (!cleanTitle) {
    throw new Error("Document title cannot be empty.");
  }

  const created = await createDriveFile({
    name: cleanTitle,
    mimeType: MIME_DOC,
  });

  const cleanContent = String(initialContent || "").trim();
  if (cleanContent) {
    await googleApiRequest(
      `${DOCS_BASE}/${encodeURIComponent(created.id)}:batchUpdate`,
      {
        method: "POST",
        body: JSON.stringify({
          requests: [
            {
              insertText: {
                location: { index: 1 },
                text: `${cleanContent}\n`,
              },
            },
          ],
        }),
      }
    );
  }

  const emails = [...getConfiguredShareEmails(), ...(Array.isArray(shareWith) ? shareWith : [])];
  const shareRes = emails.length > 0 ? await shareFileWithEmails(created.id, emails) : { shared: [] };

  return {
    documentId: created.id,
    title: created.name,
    url: `https://docs.google.com/document/d/${created.id}/edit`,
    folderPath: created.folderPath,
    sharedWith: shareRes.shared,
  };
}

export async function appendToDocument(documentId, text) {
  const cleanText = String(text || "").trim();
  if (!cleanText) {
    throw new Error("Text to append cannot be empty.");
  }

  // Fetch current endIndex so we append cleanly right before the document's final newline
  const doc = await googleApiRequest(
    `${DOCS_BASE}/${encodeURIComponent(documentId)}?fields=title,body.content.endIndex`
  );
  const content = Array.isArray(doc?.body?.content) ? doc.body.content : [];
  const lastEndIndex = content.length > 0 ? Number(content[content.length - 1].endIndex || 2) : 2;
  const insertIndex = Math.max(1, lastEndIndex - 1);
  const prefix = insertIndex > 1 ? "\n" : "";

  await googleApiRequest(
    `${DOCS_BASE}/${encodeURIComponent(documentId)}:batchUpdate`,
    {
      method: "POST",
      body: JSON.stringify({
        requests: [
          {
            insertText: {
              location: { index: insertIndex },
              text: `${prefix}${cleanText}\n`,
            },
          },
        ],
      }),
    }
  );

  return {
    documentId,
    title: doc?.title || "",
    appendedChars: cleanText.length,
    url: `https://docs.google.com/document/d/${documentId}/edit`,
  };
}

export async function replaceTextInDocument(
  documentId,
  findText,
  replaceText,
  { matchCase = false } = {}
) {
  const needle = String(findText || "");
  if (!needle) {
    throw new Error("find_text cannot be empty.");
  }

  const res = await googleApiRequest(
    `${DOCS_BASE}/${encodeURIComponent(documentId)}:batchUpdate`,
    {
      method: "POST",
      body: JSON.stringify({
        requests: [
          {
            replaceAllText: {
              containsText: {
                text: needle,
                matchCase: Boolean(matchCase),
              },
              replaceText: String(replaceText ?? ""),
            },
          },
        ],
      }),
    }
  );

  const occurrencesChanged =
    res?.replies?.[0]?.replaceAllText?.occurrencesChanged ?? 0;

  return {
    documentId,
    occurrencesChanged,
    url: `https://docs.google.com/document/d/${documentId}/edit`,
  };
}
