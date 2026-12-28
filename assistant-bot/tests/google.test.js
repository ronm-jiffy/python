import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { extractDocId, extractDocPlainText } from "../src/docs.js";
import { extractSpreadsheetId } from "../src/sheets.js";
import { getProjectFolderDisplayPath } from "../src/googleDrive.js";
import { loadChatState, rememberLinkedFile } from "../src/storage.js";

test("extractDocId parses Google Docs URLs and raw IDs", () => {
  assert.equal(
    extractDocId("https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit?usp=sharing"),
    "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"
  );
  assert.equal(
    extractDocId("1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"),
    "1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"
  );
  assert.equal(extractDocId("not-a-valid-url"), null);
});

test("extractSpreadsheetId parses Google Sheets URLs", () => {
  assert.equal(
    extractSpreadsheetId("https://docs.google.com/spreadsheets/d/1XyZ_0123456789abcdefGHIJKL/edit#gid=0"),
    "1XyZ_0123456789abcdefGHIJKL"
  );
});

test("extractDocPlainText extracts paragraphs and tables cleanly", () => {
  const fakeDoc = {
    body: {
      content: [
        { paragraph: { elements: [{ textRun: { content: "כותרת מסמך\n" } }] } },
        { paragraph: { elements: [{ textRun: { content: "שורה רגילה.\n" } }] } },
        {
          table: {
            tableRows: [
              {
                tableCells: [
                  { content: [{ paragraph: { elements: [{ textRun: { content: "יום\n" } }] } }] },
                  { content: [{ paragraph: { elements: [{ textRun: { content: "פעילות\n" } }] } }] },
                ],
              },
              {
                tableCells: [
                  { content: [{ paragraph: { elements: [{ textRun: { content: "ראשון\n" } }] } }] },
                  { content: [{ paragraph: { elements: [{ textRun: { content: "טיול בעיר\n" } }] } }] },
                ],
              },
            ],
          },
        },
      ],
    },
  };
  const text = extractDocPlainText(fakeDoc);
  assert.ok(text.includes("כותרת מסמך"));
  assert.ok(text.includes("יום | פעילות"));
  assert.ok(text.includes("ראשון | טיול בעיר"));
});

test("getProjectFolderDisplayPath defaults to antigravity/assistant-bot", () => {
  assert.equal(getProjectFolderDisplayPath(), "antigravity/assistant-bot");
});

test("rememberLinkedFile updates sheetId/docId and maintains linkedFiles list", () => {
  const testChatId = `test-google-${Date.now()}`;
  const stateFile = path.resolve("data", "chats", `${testChatId}.json`);
  try {
    const state = loadChatState(testChatId, "Test Chat", true);
    rememberLinkedFile(state, {
      id: "sheet-12345678901234567890",
      title: "תקציב טיול",
      type: "sheet",
    });
    rememberLinkedFile(state, {
      id: "doc-12345678901234567890",
      title: "מסלול טיול",
      type: "doc",
    });
    assert.equal(state.sheetId, "sheet-12345678901234567890");
    assert.equal(state.docId, "doc-12345678901234567890");
    assert.equal(state.linkedFiles.length, 2);
    assert.equal(state.linkedFiles[0].title, "מסלול טיול");
  } finally {
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  }
});
