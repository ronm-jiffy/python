import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  writeJsonAtomic,
  withChatLock,
  saveKnowledgeFile,
  listKnowledgeFiles,
  readKnowledgeFile,
} from "../src/storage.js";

test("writeJsonAtomic writes valid JSON and leaves no temp files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-atomic-"));
  const target = path.join(dir, "state.json");
  try {
    writeJsonAtomic(target, { ok: true, count: 42 });
    const parsed = JSON.parse(fs.readFileSync(target, "utf8"));
    assert.deepEqual(parsed, { ok: true, count: 42 });
    const files = fs.readdirSync(dir);
    assert.deepEqual(files, ["state.json"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("withChatLock serializes same-chat tasks and recovers after errors", async () => {
  const order = [];
  const p1 = withChatLock("chat-1", async () => {
    order.push("start-1");
    await new Promise((r) => setTimeout(r, 30));
    order.push("end-1");
  });
  const p2 = withChatLock("chat-1", async () => {
    order.push("start-2-fail");
    throw new Error("boom");
  }).catch(() => "caught");
  const p3 = withChatLock("chat-1", async () => {
    order.push("start-3");
    return "ok";
  });

  const [, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r2, "caught");
  assert.equal(r3, "ok");
  assert.deepEqual(order, ["start-1", "end-1", "start-2-fail", "start-3"]);
});

test("listKnowledgeFiles and readKnowledgeFile support search and prevent path traversal", () => {
  const testChatId = `test-knowledge-${Date.now()}`;
  const knowledgeDir = path.resolve("data", "knowledge", testChatId);
  try {
    saveKnowledgeFile(
      testChatId,
      "prague_trip.md",
      "שורה 1: טיסה לפראג\nשורה 2: מלון Grand\nשורה 3: מסעדת Lokál"
    );

    const list = listKnowledgeFiles(testChatId);
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "prague_trip.md");
    assert.ok(list[0].sizeChars > 10);

    const queryRes = readKnowledgeFile(testChatId, "prague", { query: "Lokál" });
    assert.equal(queryRes.ok, true);
    assert.ok(queryRes.content.includes("Lokál"));

    const traversalRes = readKnowledgeFile(testChatId, "../../package.json");
    assert.equal(traversalRes.ok, false);
  } finally {
    fs.rmSync(knowledgeDir, { recursive: true, force: true });
  }
});
