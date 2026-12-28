/**
 * Deterministic Markdown -> Telegram HTML converter with mobile-friendly
 * table rendering, HTML-tag-safe message splitting, and automatic plain-text fallback.
 */

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function escapeHtmlAttr(str) {
  return escapeHtml(str).replace(/"/g, "&quot;");
}

/**
 * Formats inline Markdown (code spans, links, bold, italic, strikethrough)
 * into valid Telegram HTML.
 */
function formatInline(text) {
  if (!text) return "";

  const placeholders = [];
  const hold = (html) => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `\x00INL${idx}\x00`;
  };

  let out = String(text);

  // 1. Inline code spans: `code`
  out = out.replace(/`([^`\n]+)`/g, (_, code) => {
    return hold(`<code>${escapeHtml(code)}</code>`);
  });

  // 2. Markdown links: [label](https://...)
  out = out.replace(
    /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:|tg:\/\/)[^\s)]+)\)/g,
    (_, label, url) => {
      const inner = formatInlineBasic(escapeHtml(label));
      return hold(`<a href="${escapeHtmlAttr(url)}">${inner}</a>`);
    }
  );

  // 3. Escape remaining raw HTML characters
  out = escapeHtml(out);

  // 4. Apply basic inline styles
  out = formatInlineBasic(out);

  // 5. Restore placeholders
  out = out.replace(/\x00INL(\d+)\x00/g, (_, i) => placeholders[Number(i)]);
  return out;
}

function formatInlineBasic(escapedText) {
  let out = escapedText;

  // Bold + Italic: ***text***
  out = out.replace(/\*\*\*([^\s*](?:[\s\S]*?[^\s*])?)\*\*\*/g, "<b><i>$1</i></b>");

  // Bold: **text**
  out = out.replace(/\*\*([^\s*](?:[\s\S]*?[^\s*])?)\*\*/g, "<b>$1</b>");

  // Bold: __text__ (only outside word characters so snake_case is untouched)
  out = out.replace(
    /(^|[^\p{L}\p{N}_])__([^\s_](?:[\s\S]*?[^\s_])?)__(?=$|[^\p{L}\p{N}_])/gu,
    "$1<b>$2</b>"
  );

  // Strikethrough: ~~text~~
  out = out.replace(/~~([^\s~](?:[\s\S]*?[^\s~])?)~~/g, "<s>$1</s>");

  // Italic: *text* (single asterisk, not adjacent to another asterisk)
  out = out.replace(
    /(^|[^*])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?!\*)/g,
    "$1<i>$2</i>"
  );

  // Italic: _text_ (strict boundaries so identifiers like sheet_read are untouched)
  out = out.replace(
    /(^|[^\p{L}\p{N}_])_([^\s_](?:[^_\n]*?[^\s_])?)_(?=$|[^\p{L}\p{N}_])/gu,
    "$1<i>$2</i>"
  );

  return out;
}

function isTableSeparatorLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  return /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/.test(trimmed);
}

function parseTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);

  const cells = [];
  let current = "";
  for (let i = 0; i < trimmed.length; i++) {
    if (trimmed[i] === "\\" && trimmed[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (trimmed[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += trimmed[i];
    }
  }
  cells.push(current.trim());
  return cells;
}

/**
 * Renders a Markdown table as clean mobile-friendly Telegram HTML cards.
 * - 2-column tables render compactly as "• <b>Key:</b> Value"
 * - 3+ column tables render as cards with the first column as a bold title
 *   followed by labeled bullet lines for the remaining columns.
 */
function renderTableAsCards(headers, rows) {
  if (rows.length === 0) {
    return headers.map((h) => `<b>${formatInline(h)}</b>`).join(" | ");
  }

  // Compact 2-column key/value layout
  if (headers.length === 2) {
    const lines = [];
    const h0 = headers[0]?.trim();
    const h1 = headers[1]?.trim();
    if (h0 && h1) {
      lines.push(`<b>${formatInline(h0)} — ${formatInline(h1)}</b>`);
    }
    for (const row of rows) {
      const key = row[0] ?? "";
      const val = row[1] ?? "";
      if (key && val) {
        lines.push(`• <b>${formatInline(key)}:</b> ${formatInline(val)}`);
      } else if (key || val) {
        lines.push(`• ${formatInline(key || val)}`);
      }
    }
    return lines.join("\n");
  }

  // 3+ column mobile cards
  const cards = [];
  for (const row of rows) {
    const cardLines = [];
    const titleVal = (row[0] ?? "").trim();
    if (titleVal) {
      cardLines.push(`▫️ <b>${formatInline(titleVal)}</b>`);
    }
    for (let c = 1; c < headers.length; c++) {
      const colName = (headers[c] ?? "").trim();
      const cellVal = (row[c] ?? "").trim();
      if (!cellVal) continue;
      if (colName) {
        cardLines.push(`  • ${formatInline(colName)}: ${formatInline(cellVal)}`);
      } else {
        cardLines.push(`  • ${formatInline(cellVal)}`);
      }
    }
    if (cardLines.length > 0) {
      cards.push(cardLines.join("\n"));
    }
  }
  return cards.join("\n\n");
}

/**
 * Converts standard Markdown text (e.g. Gemini output) to Telegram-safe HTML.
 */
export function markdownToTelegramHtml(markdown) {
  if (!markdown) return "";

  const normalized = String(markdown).replace(/\r\n?/g, "\n");
  const codeBlocks = [];

  // Extract fenced code blocks first so their contents are never parsed as Markdown
  const withCodePlaceholders = normalized.replace(
    /```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*?)```/g,
    (_, lang, code) => {
      const idx = codeBlocks.length;
      const cleanCode = code.replace(/\n$/, "");
      const escaped = escapeHtml(cleanCode);
      const html = lang
        ? `<pre><code class="language-${escapeHtmlAttr(lang)}">${escaped}</code></pre>`
        : `<pre><code>${escaped}</code></pre>`;
      codeBlocks.push(html);
      return `\n\x00CODEBLOCK${idx}\x00\n`;
    }
  );

  const lines = withCodePlaceholders.split("\n");
  const outLines = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Placeholder for fenced code block
    const cbMatch = line.trim().match(/^\x00CODEBLOCK(\d+)\x00$/);
    if (cbMatch) {
      outLines.push(codeBlocks[Number(cbMatch[1])]);
      i += 1;
      continue;
    }

    // Markdown table detection: header row + separator row
    if (
      line.includes("|") &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1])
    ) {
      const headers = parseTableRow(line);
      const rows = [];
      i += 2;
      while (
        i < lines.length &&
        lines[i].trim() !== "" &&
        lines[i].includes("|") &&
        !/^\x00CODEBLOCK\d+\x00$/.test(lines[i].trim())
      ) {
        rows.push(parseTableRow(lines[i]));
        i += 1;
      }
      outLines.push(renderTableAsCards(headers, rows));
      continue;
    }

    // Expandable blockquote group: contiguous lines starting with ">>"
    if (/^\s*>>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^\s*>>\s?/.test(lines[i])) {
        const innerLine = lines[i]
          .replace(/^\s*>>\s?/, "")
          .replace(/^[-*]\s+/, "• ");
        quoteLines.push(formatInline(innerLine));
        i += 1;
      }
      outLines.push(`<blockquote expandable>${quoteLines.join("\n")}</blockquote>`);
      continue;
    }

    // Blockquote group: contiguous lines starting with ">"
    if (/^\s*>\s?/.test(line)) {
      const quoteLines = [];
      while (
        i < lines.length &&
        /^\s*>\s?/.test(lines[i]) &&
        !/^\s*>>\s?/.test(lines[i])
      ) {
        const innerLine = lines[i]
          .replace(/^\s*>\s?/, "")
          .replace(/^[-*]\s+/, "• ");
        quoteLines.push(formatInline(innerLine));
        i += 1;
      }
      outLines.push(`<blockquote>${quoteLines.join("\n")}</blockquote>`);
      continue;
    }

    // Horizontal rule
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      outLines.push("──────────");
      i += 1;
      continue;
    }

    // Headings: # Heading -> bold line
    const headingMatch = line.match(/^\s*#{1,6}\s+(.+?)\s*#*$/);
    if (headingMatch) {
      // Avoid double <b><b>...</b></b> if Gemini wrote "### **Title**"
      const inner = headingMatch[1].replace(/^\*\*(.+)\*\*$/, "$1");
      outLines.push(`<b>${formatInline(inner)}</b>`);
      i += 1;
      continue;
    }

    // Unordered list items: - item / * item -> clean bullet
    const bulletMatch = line.match(/^(\s*)[-*]\s+(.+)$/);
    if (bulletMatch) {
      const indent = bulletMatch[1].length >= 2 ? "  " : "";
      outLines.push(`${indent}• ${formatInline(bulletMatch[2])}`);
      i += 1;
      continue;
    }

    // Regular line
    outLines.push(formatInline(line));
    i += 1;
  }

  return outLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Splits a Telegram HTML string into chunks <= maxLen while preserving
 * balanced HTML tags across chunk boundaries and never cutting inside a tag/entity.
 */
export function splitTelegramHtml(html, maxLen = 3800) {
  if (!html) return [];
  if (html.length <= maxLen) return [html];

  const chunks = [];
  let remaining = html;

  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }

    let cut = findSafeSplitIndex(remaining, maxLen);
    const rawPiece = remaining.slice(0, cut);
    const openTags = getUnclosedTags(rawPiece);

    const closing = [...openTags]
      .reverse()
      .map((t) => `</${t.name}>`)
      .join("");
    const reopening = openTags.map((t) => t.openTag).join("");

    chunks.push(rawPiece.trimEnd() + closing);
    remaining = reopening + remaining.slice(cut).trimStart();
  }

  return chunks.filter((c) => c.trim().length > 0);
}

function findSafeSplitIndex(str, maxLen) {
  // Reserve headroom for closing tags
  const limit = Math.max(200, maxLen - 80);

  let idx = str.lastIndexOf("\n\n", limit);
  if (idx < limit * 0.4) {
    idx = str.lastIndexOf("\n", limit);
  }
  if (idx < limit * 0.4) {
    idx = str.lastIndexOf(" ", limit);
  }
  if (idx <= 0) {
    idx = limit;
  }

  // Ensure we don't split inside an HTML tag "<...>"
  const lastLt = str.lastIndexOf("<", idx);
  const lastGt = str.lastIndexOf(">", idx);
  if (lastLt > lastGt && lastLt > 0) {
    idx = lastLt;
  }

  // Ensure we don't split inside an HTML entity "&...;"
  const lastAmp = str.lastIndexOf("&", idx);
  const lastSemi = str.lastIndexOf(";", idx);
  if (lastAmp > lastSemi && idx - lastAmp < 12 && lastAmp > 0) {
    idx = lastAmp;
  }

  return idx;
}

function getUnclosedTags(htmlFragment) {
  const stack = [];
  const tagRegex = /<(\/?)([a-zA-Z]+)(?:\s[^>]*)?>/g;
  let match;
  while ((match = tagRegex.exec(htmlFragment)) !== null) {
    const isClosing = match[1] === "/";
    const name = match[2].toLowerCase();
    if (!isClosing) {
      stack.push({ name, openTag: match[0] });
    } else {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].name === name) {
          stack.splice(i, 1);
          break;
        }
      }
    }
  }
  return stack;
}

function isTelegramParseError(err) {
  const msg = String(err?.description || err?.message || "");
  return /can't parse entities|unsupported start tag|can't find end tag|Bad Request:.*tag/i.test(
    msg
  );
}

/**
 * Sends a Markdown text using Telegram HTML formatting, split safely for long
 * messages, with an automatic plain-text fallback if Telegram rejects HTML.
 */
export async function sendFormattedMarkdown(sendFn, markdownText, extraOptions = {}) {
  const raw = String(markdownText || "").trim();
  if (!raw) return;

  const html = markdownToTelegramHtml(raw);
  const htmlChunks = splitTelegramHtml(html, 3800);

  for (let i = 0; i < htmlChunks.length; i++) {
    const chunk = htmlChunks[i];
    const isLast = i === htmlChunks.length - 1;
    const opts = {
      parse_mode: "HTML",
      link_preview_options: { is_disabled: true },
      ...(isLast ? extraOptions : {}),
    };
    try {
      await sendFn(chunk, opts);
    } catch (err) {
      if (!isTelegramParseError(err)) {
        throw err;
      }
      console.warn("Telegram HTML parse error, falling back to plain text:", err.message);
      // Strip HTML tags for safe fallback of this chunk
      const plainFallback = chunk
        .replace(/<[^>]+>/g, "")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&");
      const fallbackOpts = { ...(isLast ? extraOptions : {}) };
      delete fallbackOpts.parse_mode;
      await sendFn(plainFallback, fallbackOpts);
    }
  }
}
