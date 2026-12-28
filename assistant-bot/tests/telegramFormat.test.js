import test from "node:test";
import assert from "node:assert/strict";
import {
  markdownToTelegramHtml,
  splitTelegramHtml,
  sendFormattedMarkdown,
} from "../src/telegramFormat.js";

test("escapes raw HTML entities and formats bold/italic/code/links", () => {
  const input = [
    "### **תחזית למחר**",
    "טמפרטורה: **18°** (פחות מ-20 < 25 & רוח *חזקה*)",
    "פקודה: `/wa_summary` וגם שם מזהה sheet_read לא נפגע",
    "קישור: [תחזית מלאה](https://example.com/a?x=1&y=2)",
  ].join("\n");

  const html = markdownToTelegramHtml(input);
  assert.ok(html.includes("<b>תחזית למחר</b>"));
  assert.ok(html.includes("<b>18°</b>"));
  assert.ok(html.includes("20 &lt; 25 &amp; רוח <i>חזקה</i>"));
  assert.ok(html.includes("<code>/wa_summary</code>"));
  assert.ok(html.includes("sheet_read"));
  assert.ok(!html.includes("<i>read</i>"));
  assert.ok(
    html.includes('<a href="https://example.com/a?x=1&amp;y=2">תחזית מלאה</a>')
  );
});

test("converts 3-column Markdown tables into mobile-friendly cards", () => {
  const md = [
    "| יום | טמפ' | גשם |",
    "| --- | --- | --- |",
    "| שני | 18° | **80%** (6 מ\"מ) |",
    "| שלישי | 21° | 10% |",
  ].join("\n");

  const html = markdownToTelegramHtml(md);
  assert.ok(html.includes("▫️ <b>שני</b>"));
  assert.ok(html.includes("• טמפ': 18°"));
  assert.ok(html.includes("• גשם: <b>80%</b>"));
  assert.ok(html.includes("▫️ <b>שלישי</b>"));
});

test("converts 2-column Markdown tables into compact key-value bullets", () => {
  const md = [
    "| פרט | ערך |",
    "| --- | --- |",
    "| טיסה | LY385 |",
    "| מלון | Grand Prague |",
  ].join("\n");

  const html = markdownToTelegramHtml(md);
  assert.ok(html.includes("<b>פרט — ערך</b>"));
  assert.ok(html.includes("• <b>טיסה:</b> LY385"));
  assert.ok(html.includes("• <b>מלון:</b> Grand Prague"));
});

test("preserves fenced code blocks without parsing markdown inside", () => {
  const md = "```js\nconst x = a < b && **notBold**;\n```";
  const html = markdownToTelegramHtml(md);
  assert.equal(
    html,
    '<pre><code class="language-js">const x = a &lt; b &amp;&amp; **notBold**;</code></pre>'
  );
});

test("converts blockquotes, expandable blockquotes, and bullet lists", () => {
  const md = [
    "> הערה **חשובה**",
    "> שורה שנייה",
    "",
    ">> - **יעל** · *ב1 רבין* — יומולדת מאתמול",
    ">> • **עופרי** · *ד'2* — בית כנסת",
    "",
    "- פריט ראשון",
    "* פריט שני",
  ].join("\n");
  const html = markdownToTelegramHtml(md);
  assert.ok(html.includes("<blockquote>הערה <b>חשובה</b>\nשורה שנייה</blockquote>"));
  assert.ok(
    html.includes(
      "<blockquote expandable>• <b>יעל</b> · <i>ב1 רבין</i> — יומולדת מאתמול\n• <b>עופרי</b> · <i>ד'2</i> — בית כנסת</blockquote>"
    )
  );
  assert.ok(html.includes("• פריט ראשון"));
  assert.ok(html.includes("• פריט שני"));
});

test("splitTelegramHtml keeps HTML tags balanced across chunks", () => {
  const longBody = "שורה ארוכה ".repeat(60);
  const html = `<b>${longBody}\n${longBody}</b>`;
  const chunks = splitTelegramHtml(html, 400);
  assert.ok(chunks.length >= 2);
  for (const chunk of chunks) {
    assert.ok(chunk.startsWith("<b>"), `chunk should open <b>: ${chunk.slice(0, 20)}`);
    assert.ok(chunk.endsWith("</b>"), `chunk should close </b>: ${chunk.slice(-20)}`);
  }
});

test("sendFormattedMarkdown falls back to plain text on Telegram parse error", async () => {
  const calls = [];
  let failOnce = true;
  const fakeSend = async (text, opts) => {
    calls.push({ text, opts });
    if (failOnce && opts.parse_mode === "HTML") {
      failOnce = false;
      throw new Error("Bad Request: can't parse entities: Unsupported start tag");
    }
  };

  await sendFormattedMarkdown(fakeSend, "שלום **עולם**");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].opts.parse_mode, "HTML");
  assert.equal(calls[1].opts.parse_mode, undefined);
  assert.equal(calls[1].text, "שלום עולם");
});
