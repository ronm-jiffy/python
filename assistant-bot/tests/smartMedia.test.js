import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { selectToolsForContext } from "../src/gemini.js";
import {
  addToWatchlist,
  formatTvStatusMarkdown,
  formatWatchlistMarkdown,
  listWatchlist,
  removeFromWatchlist,
} from "../src/smartMedia.js";

test("selectToolsForContext routes Hebrew and English TV/movie prompts to media tools", () => {
  const emptyState = { chatId: "test-media-routing", history: [] };

  const playSel = selectToolsForContext("תנגן את הסרט Inception בטלוויזיה", emptyState);
  assert.ok(playSel.activeDomains.has("media"));
  assert.ok(playSel.tools.some((t) => t.name === "media_play"));
  assert.ok(playSel.tools.some((t) => t.name === "media_watchlist_add"));
  assert.ok(!playSel.tools.some((t) => t.name === "sheet_create"));

  const subSel = selectToolsForContext("תזיז את הכתוביות ב-0.5 שניות", emptyState);
  assert.ok(subSel.activeDomains.has("media"));
  assert.ok(subSel.tools.some((t) => t.name === "media_subtitles"));

  const dlSel = selectToolsForContext("תוריד לי את הסרט לשרת ובדוק שטח פנוי", emptyState);
  assert.ok(dlSel.activeDomains.has("media"));
  assert.ok(dlSel.tools.some((t) => t.name === "media_download"));
  assert.ok(dlSel.tools.some((t) => t.name === "media_downloads_status"));
  assert.ok(dlSel.tools.some((t) => t.name === "media_download_cancel"));
  assert.ok(dlSel.tools.some((t) => t.name === "media_local_library"));

  const earcSel = selectToolsForContext("אין סאונד בטלוויזיה תבדוק eARC", emptyState);
  assert.ok(earcSel.activeDomains.has("media"));
  assert.ok(earcSel.tools.some((t) => t.name === "media_earc_diagnose"));

  const plainSel = selectToolsForContext("מה השעה עכשיו?", emptyState);
  assert.ok(!plainSel.activeDomains.has("media"));
});

test("watchlist CRUD supports add, deduplicate, list, and remove", async () => {
  const wlFile = path.resolve("data", "media-watchlist.json");
  const hadFile = fs.existsSync(wlFile);
  const backup = hadFile ? fs.readFileSync(wlFile, "utf8") : null;

  try {
    if (fs.existsSync(wlFile)) fs.unlinkSync(wlFile);

    const added = await addToWatchlist({
      query: "Inception",
      imdbId: "tt1375666",
      title: "Inception",
      year: "2010",
      mediaType: "movie",
      note: "לסוף שבוע",
      addedBy: "Ron",
      resolveRemote: false,
    });
    assert.equal(added.ok, true);
    assert.equal(added.alreadyExisted, false);

    // Duplicate by imdbId updates note instead of duplicating
    const dup = await addToWatchlist({
      query: "Inception",
      imdbId: "tt1375666",
      note: "עם הילדים",
      resolveRemote: false,
    });
    assert.equal(dup.ok, true);
    assert.equal(dup.alreadyExisted, true);
    assert.equal(listWatchlist().count, 1);

    const md = formatWatchlistMarkdown(listWatchlist());
    assert.ok(md.includes("**Inception** (2010)"));
    assert.ok(md.includes("עם הילדים"));

    const removed = removeFromWatchlist({ index: 1 });
    assert.equal(removed.ok, true);
    assert.equal(removed.removed.imdbId, "tt1375666");
    assert.equal(listWatchlist().count, 0);
  } finally {
    if (hadFile && backup !== null) {
      fs.writeFileSync(wlFile, backup, "utf8");
    } else if (fs.existsSync(wlFile)) {
      fs.unlinkSync(wlFile);
    }
  }
});

test("formatTvStatusMarkdown renders active playback and Continue Watching cleanly", () => {
  const md = formatTvStatusMarkdown(
    {
      tv_online: true,
      torrserver_online: true,
      status: "playing",
      title: "Reacher",
      media_type: "series",
      season: 2,
      episode: 3,
      playback: { position_sec: 1250, duration_sec: 3000 },
      subtitle: { name: "Hebrew #1" },
    },
    [{ title: "Severance", media_type: "series", season: 2, episode: 4, is_next_episode: true }],
    2
  );
  assert.ok(md.includes("**Reacher S02E03**"));
  assert.ok(md.includes("20:50 / 50:00"));
  assert.ok(md.includes("Hebrew #1"));
  assert.ok(md.includes("**Severance S02E04**"));
});
