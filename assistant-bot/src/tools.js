import dns from "node:dns/promises";
import net from "node:net";
import { Type } from "@google/genai";
import {
  addNote,
  deleteNoteByIndex,
  readKnowledgeFile,
  rememberLinkedFile,
} from "./storage.js";
import { DEFAULT_LOCATION, getWeatherForecast } from "./weather.js";
import {
  addReminder,
  cancelChatReminderByIndex,
  formatLocalDateTime,
  listChatReminders,
} from "./reminders.js";
import { getGoogleAuthMode, isGoogleConfigured } from "./googleAuth.js";
import {
  getProjectFolderDisplayPath,
  listProjectFiles,
} from "./googleDrive.js";
import {
  addSheetTab,
  appendSheetRows,
  createSpreadsheet,
  extractSpreadsheetId,
  getSpreadsheetInfo,
  isSheetsConfigured,
  readSheetRange,
  updateSheetRange,
} from "./sheets.js";
import {
  appendToDocument,
  createDocument,
  extractDocId,
  isDocsConfigured,
  readDocument,
  replaceTextInDocument,
} from "./docs.js";
import {
  createCalendarEvent,
  DEFAULT_CALENDAR_ID,
  deleteCalendarEvent,
  isCalendarConfigured,
  listCalendarEvents,
  listCalendars,
  updateCalendarEvent,
} from "./calendar.js";
import {
  addWatchedGroupsToChat,
  ensureChatWhatsAppConfig,
  fetchNewMessagesForWatchedGroups,
  listWhatsAppGroups,
  markDigestCheckpoint,
  removeWatchedGroupsByIds,
  searchAllActiveGroupsByKeyword,
  searchWatchedWhatsAppMessages,
  WHATSAPP_SUMMARY_FORMAT_GUIDE,
} from "./whatsapp.js";

const FETCH_TIMEOUT_MS = 10000;
const MAX_FETCH_CHARS = 12000;

export const TOOL_DECLARATIONS = [
  {
    name: "web_search",
    description:
      "Search the live web for up-to-date information such as restaurants, attractions, opening hours, car rental tips, prices, or travel advice. For weather forecasts, always prefer the dedicated get_weather tool instead.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Search query (in English or Hebrew, whichever gives better results).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_weather",
    description: `Get structured, reliable current weather and hourly/daily forecast (temperature, rain mm, rain probability %, wind, weather condition) powered by Open-Meteo. Defaults to ${DEFAULT_LOCATION} if no location is specified.`,
    parameters: {
      type: Type.OBJECT,
      properties: {
        location: {
          type: Type.STRING,
          description: `City or town name in Hebrew or English (e.g. 'פרדס חנה-כרכור', 'תל אביב', 'פראג'). Leave empty to use the default location (${DEFAULT_LOCATION}).`,
        },
        location_en: {
          type: Type.STRING,
          description:
            "Optional English transliteration/name of the location (e.g. 'Prague', 'Pardes Hanna-Karkur') to guarantee accurate geocoding for less common places.",
        },
        days: {
          type: Type.INTEGER,
          description: "Number of forecast days to return (1 to 14, default 5).",
        },
        include_hourly: {
          type: Type.BOOLEAN,
          description:
            "Include hour-by-hour forecast for the next 48 hours (default true; great for checking rain timing today/tomorrow).",
        },
      },
    },
  },
  {
    name: "fetch_url",
    description:
      "Fetch and read the text content of a public web page URL shared by the user or found in search results.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        url: {
          type: Type.STRING,
          description: "The full http:// or https:// URL to read.",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "read_knowledge_file",
    description:
      "Read or search an uploaded knowledge file (.txt/.md/.csv/.json) stored in this chat's permanent memory. Use whenever the user's question may relate to one of the files listed under Uploaded Knowledge Files.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        file_name: {
          type: Type.STRING,
          description: "Exact or partial file name from the Uploaded Knowledge Files list.",
        },
        query: {
          type: Type.STRING,
          description:
            "Optional keyword or phrase to search inside the file and return matching excerpts with context (recommended for large files).",
        },
        offset: {
          type: Type.INTEGER,
          description:
            "Optional character offset when paginating through a large file without a query (default 0).",
        },
      },
      required: ["file_name"],
    },
  },
  {
    name: "save_note",
    description:
      "Save an important fact, booking detail, decision, or list item to this group's permanent memory (notes).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        text: {
          type: Type.STRING,
          description: "Concise note text to save permanently in the group's memory.",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "delete_note",
    description:
      "Delete a previously saved note from this group's permanent memory using its 1-based index number.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        index: {
          type: Type.INTEGER,
          description: "1-based note index number from the group's Pinned Group Notes list.",
        },
      },
      required: ["index"],
    },
  },
  {
    name: "schedule_reminder",
    description:
      "Schedule a Telegram reminder message to be sent to this chat at a specific future date and time.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        text: {
          type: Type.STRING,
          description: "What to remind the group about.",
        },
        due_at_iso: {
          type: Type.STRING,
          description:
            "Exact ISO-8601 timestamp with timezone offset (e.g. '2026-12-25T19:00:00+02:00') computed from the current local date/time.",
        },
      },
      required: ["text", "due_at_iso"],
    },
  },
  {
    name: "list_reminders",
    description: "List all upcoming scheduled reminders for this chat.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "cancel_reminder",
    description:
      "Cancel an upcoming reminder in this chat by its 1-based index number from list_reminders.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        index: {
          type: Type.INTEGER,
          description: "1-based reminder index number to cancel.",
        },
      },
      required: ["index"],
    },
  },
  {
    name: "drive_list_files",
    description:
      "List Google Docs and Google Sheets inside the bot's Drive project folder (antigravity/assistant-bot), along with files linked to this chat. Use when the user wants to find an existing Doc or Sheet.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        type: {
          type: Type.STRING,
          description: "Filter by file type: 'all' (default), 'sheet', or 'doc'.",
        },
        query: {
          type: Type.STRING,
          description: "Optional substring to filter by file title.",
        },
      },
    },
  },
  {
    name: "sheet_create",
    description:
      "Create a brand-new Google Sheet automatically inside the Drive folder antigravity/assistant-bot, optionally with custom tab names and initial rows (e.g. header row + data), and link it to this chat.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {
          type: Type.STRING,
          description: "Title of the new Google Sheet (e.g. 'תקציב טיול פראג').",
        },
        tabs: {
          type: Type.ARRAY,
          description: "Optional list of tab/worksheet names to create.",
          items: { type: Type.STRING },
        },
        initial_rows: {
          type: Type.ARRAY,
          description:
            "Optional 2D array of initial rows (header + data) to populate into the first tab.",
          items: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
      },
      required: ["title"],
    },
  },
  {
    name: "sheet_get_info",
    description:
      "Get the title and list of tab/sheet names of the active Google Sheet linked to this chat (or a specific spreadsheet_id).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        spreadsheet_id: {
          type: Type.STRING,
          description: "Optional Google Spreadsheet ID or URL. Omit to use the chat's linked Sheet.",
        },
      },
    },
  },
  {
    name: "sheet_read",
    description:
      "Read rows/cells from a Google Sheet (e.g. range 'Sheet1!A1:G100' or just a tab name like 'מלונות'). Defaults to the chat's linked Sheet.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        range: {
          type: Type.STRING,
          description: "A1 notation range or tab name to read.",
        },
        spreadsheet_id: {
          type: Type.STRING,
          description: "Optional Google Spreadsheet ID or URL. Omit to use the chat's linked Sheet.",
        },
      },
      required: ["range"],
    },
  },
  {
    name: "sheet_append_rows",
    description:
      "Append one or more new rows to a tab in a Google Sheet. Defaults to the chat's linked Sheet.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        sheet_name: {
          type: Type.STRING,
          description: "Tab name (or range like 'Sheet1!A1') where rows should be appended.",
        },
        rows: {
          type: Type.ARRAY,
          description: "Array of rows, where each row is an array of cell strings.",
          items: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
        spreadsheet_id: {
          type: Type.STRING,
          description: "Optional Google Spreadsheet ID or URL. Omit to use the chat's linked Sheet.",
        },
      },
      required: ["sheet_name", "rows"],
    },
  },
  {
    name: "sheet_update_range",
    description:
      "Update specific cells/range in a Google Sheet. Defaults to the chat's linked Sheet.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        range: {
          type: Type.STRING,
          description: "Exact A1 range to update, e.g. 'מלונות!C4:D4'.",
        },
        values: {
          type: Type.ARRAY,
          description: "2D array of string values matching the range.",
          items: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
        spreadsheet_id: {
          type: Type.STRING,
          description: "Optional Google Spreadsheet ID or URL. Omit to use the chat's linked Sheet.",
        },
      },
      required: ["range", "values"],
    },
  },
  {
    name: "sheet_add_tab",
    description:
      "Create a new tab (worksheet) with the given title inside a Google Sheet. Defaults to the chat's linked Sheet.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {
          type: Type.STRING,
          description: "Name of the new tab to create (e.g. 'מסעדות', 'רכב', 'תקציב').",
        },
        spreadsheet_id: {
          type: Type.STRING,
          description: "Optional Google Spreadsheet ID or URL. Omit to use the chat's linked Sheet.",
        },
      },
      required: ["title"],
    },
  },
  {
    name: "doc_create",
    description:
      "Create a new Google Doc automatically inside the Drive folder antigravity/assistant-bot, optionally with initial text content, and link it to this chat.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {
          type: Type.STRING,
          description: "Title of the new Google Doc (e.g. 'מסלול טיול לפראג').",
        },
        content: {
          type: Type.STRING,
          description: "Optional initial plain-text content to write into the new document.",
        },
      },
      required: ["title"],
    },
  },
  {
    name: "doc_read",
    description:
      "Read the text content of a Google Doc. Defaults to the chat's linked Google Doc if document_id is omitted.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        document_id: {
          type: Type.STRING,
          description: "Optional Google Doc ID or URL. Omit to use the chat's linked Doc.",
        },
      },
    },
  },
  {
    name: "doc_append",
    description:
      "Append new text/paragraphs to the end of a Google Doc. Defaults to the chat's linked Google Doc if document_id is omitted.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        text: {
          type: Type.STRING,
          description: "Text to append to the end of the document.",
        },
        document_id: {
          type: Type.STRING,
          description: "Optional Google Doc ID or URL. Omit to use the chat's linked Doc.",
        },
      },
      required: ["text"],
    },
  },
  {
    name: "doc_replace_text",
    description:
      "Find and replace text across a Google Doc. Defaults to the chat's linked Google Doc if document_id is omitted.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        find_text: {
          type: Type.STRING,
          description: "Exact text to find.",
        },
        replace_text: {
          type: Type.STRING,
          description: "Replacement text.",
        },
        match_case: {
          type: Type.BOOLEAN,
          description: "Case-sensitive search (default false).",
        },
        document_id: {
          type: Type.STRING,
          description: "Optional Google Doc ID or URL. Omit to use the chat's linked Doc.",
        },
      },
      required: ["find_text", "replace_text"],
    },
  },
  {
    name: "calendar_list_calendars",
    description:
      "List all Google Calendars accessible to the user (e.g. primary personal calendar, shared family calendar, kids' schedules) along with their IDs.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "calendar_list_events",
    description:
      "List or search upcoming Google Calendar events within a date range (defaults to the next 7 days in Asia/Jerusalem).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        days: {
          type: Type.INTEGER,
          description: "Number of days ahead to fetch when time_max_iso is omitted (1 to 90, default 7).",
        },
        time_min_iso: {
          type: Type.STRING,
          description: "Optional ISO-8601 start timestamp with timezone offset (e.g. '2026-12-28T00:00:00+02:00').",
        },
        time_max_iso: {
          type: Type.STRING,
          description: "Optional ISO-8601 end timestamp with timezone offset.",
        },
        query: {
          type: Type.STRING,
          description: "Optional search keyword to filter events by title, description, or location.",
        },
        calendar_id: {
          type: Type.STRING,
          description: "Optional Google Calendar ID (defaults to this chat's calendar or 'primary').",
        },
      },
    },
  },
  {
    name: "calendar_create_event",
    description:
      "Create a new Google Calendar event (timed or all-day). Supports location, description, and optional attendee emails.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        summary: {
          type: Type.STRING,
          description: "Event title (e.g. 'מסיבת חנוכה בגן' or 'תור לרופא שיניים').",
        },
        start_iso: {
          type: Type.STRING,
          description:
            "Start timestamp in ISO-8601 with timezone offset (e.g. '2026-12-30T17:00:00+02:00') or YYYY-MM-DD for all-day events.",
        },
        end_iso: {
          type: Type.STRING,
          description:
            "Optional end timestamp in ISO-8601 (defaults to 1 hour after start for timed events, or next day for all-day events).",
        },
        all_day: {
          type: Type.BOOLEAN,
          description: "Set true for all-day events (default false).",
        },
        location: {
          type: Type.STRING,
          description: "Optional address or place name.",
        },
        description: {
          type: Type.STRING,
          description: "Optional event notes/details.",
        },
        attendees: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: "Optional list of guest email addresses to invite.",
        },
        calendar_id: {
          type: Type.STRING,
          description: "Optional Google Calendar ID (defaults to this chat's calendar or 'primary').",
        },
      },
      required: ["summary", "start_iso"],
    },
  },
  {
    name: "calendar_update_event",
    description:
      "Update an existing Google Calendar event by event_id (get the event_id first via calendar_list_events).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        event_id: {
          type: Type.STRING,
          description: "Google Calendar event ID to update.",
        },
        summary: { type: Type.STRING, description: "Updated title." },
        start_iso: { type: Type.STRING, description: "Updated start ISO timestamp or YYYY-MM-DD." },
        end_iso: { type: Type.STRING, description: "Updated end ISO timestamp or YYYY-MM-DD." },
        all_day: { type: Type.BOOLEAN, description: "True if updated event is all-day." },
        location: { type: Type.STRING, description: "Updated location." },
        description: { type: Type.STRING, description: "Updated description." },
        calendar_id: { type: Type.STRING, description: "Optional Google Calendar ID." },
      },
      required: ["event_id"],
    },
  },
  {
    name: "calendar_delete_event",
    description:
      "Delete a Google Calendar event by event_id (get the event_id first via calendar_list_events).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        event_id: {
          type: Type.STRING,
          description: "Google Calendar event ID to delete.",
        },
        calendar_id: {
          type: Type.STRING,
          description: "Optional Google Calendar ID.",
        },
      },
      required: ["event_id"],
    },
  },
  {
    name: "whatsapp_digest",
    description:
      "Fetch all new messages from the watched WhatsApp groups since the last summary (or for the last N hours if hours_override is specified), and advance the checkpoint. Always present the digest following the exact formatting instructions returned in `formatGuide` (grouped by child/category, `>` quote cards for urgent tasks, and `>>` collapsible block for low-priority chatter).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        hours_override: {
          type: Type.NUMBER,
          description:
            "Optional: look back N hours instead of using the last-summary checkpoint (leave omitted for normal incremental summary).",
        },
      },
    },
  },
  {
    name: "whatsapp_read_group",
    description:
      "Read or search recent full messages from one or more watched WhatsApp groups WITHOUT advancing the summary checkpoint. Use this whenever the user asks to elaborate on a topic from a WhatsApp summary (e.g. 'when is the birthday?', 'what should we bring?', 'show me details about X in class B1').",
    parameters: {
      type: Type.OBJECT,
      properties: {
        group_query: {
          type: Type.STRING,
          description:
            "Optional partial name or description of the WhatsApp group (e.g. 'כיתה ב', 'רבין', 'משפחה'). Leave empty to search across all watched groups.",
        },
        keyword: {
          type: Type.STRING,
          description:
            "Optional keyword/name to filter messages (returns matching messages plus surrounding replies for context). Leave empty to get the most recent messages in that group.",
        },
        hours_back: {
          type: Type.NUMBER,
          description: "How many hours back to search (default 168 = 7 days).",
        },
      },
    },
  },
  {
    name: "whatsapp_list_all_groups",
    description:
      "List ALL available WhatsApp groups (id, name, lastActiveLocal, isWatchedInThisChat). Use this whenever the user asks to find groups matching topics/classes/names (e.g. 'all groups related to B1, D2, or Yakinton') so you can present the matching list or add them to this chat's watch-list.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "whatsapp_watch_groups",
    description:
      "Add one or more WhatsApp groups to THIS Telegram chat's watch-list (each Telegram group/chat maintains its own separate watch-list). Call whatsapp_list_all_groups or whatsapp_search_all_active_groups first to get the exact group IDs.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        groups: {
          type: Type.ARRAY,
          description: "List of WhatsApp groups to add to this chat's watch-list.",
          items: {
            type: Type.OBJECT,
            properties: {
              id: { type: Type.STRING, description: "Exact WhatsApp group ID ending in @g.us" },
              name: { type: Type.STRING, description: "Group display name" },
              about: { type: Type.STRING, description: "Optional short label of who/what the group is about" },
            },
            required: ["id", "name"],
          },
        },
      },
      required: ["groups"],
    },
  },
  {
    name: "whatsapp_unwatch_groups",
    description:
      "Remove one or more WhatsApp groups from THIS Telegram chat's watch-list by their exact group IDs.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        group_ids: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: "Array of WhatsApp group IDs to remove.",
        },
      },
      required: ["group_ids"],
    },
  },
  {
    name: "whatsapp_search_all_active_groups",
    description:
      "Search across ALL WhatsApp groups that had activity in the last N days for messages or senders mentioning a specific person/keyword (e.g. 'find all active groups from the last week where Tzabar appears'). Returns matching groups with their IDs and sample messages.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        keyword: {
          type: Type.STRING,
          description: "Person name or keyword to search for (in Hebrew or English).",
        },
        days_back: {
          type: Type.NUMBER,
          description: "How many days back to scan active groups (default 7, max 30).",
        },
      },
      required: ["keyword"],
    },
  },
];

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number);
    const [a, b] = parts;
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 169 && b === 254) return true; // 169.254.0.0/16
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === "::1" || lower === "::") return true;
    if (lower.startsWith("fc") || lower.startsWith("fd")) return true; // ULA
    if (lower.startsWith("fe80")) return true; // link-local
    if (lower.startsWith("::ffff:")) {
      return isPrivateIp(lower.slice(7));
    }
    return false;
  }
  return true;
}

async function assertPublicUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid URL format.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http and https URLs are allowed.");
  }

  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".lan")
  ) {
    throw new Error("Access to local network hostnames is blocked for security.");
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error("Access to private IP addresses is blocked for security.");
    }
    return parsed.toString();
  }

  const records = await dns.lookup(host, { all: true });
  if (!records || records.length === 0) {
    throw new Error("Could not resolve hostname.");
  }
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      throw new Error("URL resolves to a private network IP and is blocked for security.");
    }
  }

  return parsed.toString();
}

function stripHtml(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function runTavilySearch(query, apiKey) {
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: 6,
      search_depth: "basic",
    }),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`Tavily search failed (${res.status})`);
  }

  const data = await res.json();
  return (data.results || []).map((r) => ({
    title: r.title || "",
    url: r.url || "",
    snippet: r.content || "",
  }));
}

async function runDuckDuckGoSearch(query) {
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "en-US,en;q=0.9,he;q=0.8",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`DuckDuckGo search failed (${res.status})`);
  }

  const html = await res.text();
  const results = [];
  const blockRegex = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?(?:<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>|<div[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/div>)?/gi;

  let match;
  while ((match = blockRegex.exec(html)) !== null && results.length < 6) {
    let link = decodeHtmlEntities(match[1]);
    // Unwrap DuckDuckGo redirect links if present
    const uddgMatch = link.match(/[?&]uddg=([^&]+)/);
    if (uddgMatch) {
      try {
        link = decodeURIComponent(uddgMatch[1]);
      } catch {
        // keep original
      }
    }
    const title = decodeHtmlEntities(match[2].replace(/<[^>]+>/g, ""));
    const snippetRaw = match[3] || match[4] || "";
    const snippet = decodeHtmlEntities(snippetRaw.replace(/<[^>]+>/g, ""));
    if (title && link) {
      results.push({ title, url: link, snippet });
    }
  }

  return results;
}

async function runBingRssSearch(query) {
  const url = `https://www.bing.com/search?q=${encodeURIComponent(query)}&format=rss`;
  const res = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      "Accept-Language": "he-IL,he;q=0.9,en-US;q=0.8,en;q=0.7",
    },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (!res.ok) {
    throw new Error(`Bing RSS search failed (${res.status})`);
  }

  const xml = await res.text();
  const results = [];
  const itemRegex =
    /<item>[\s\S]*?<title>([\s\S]*?)<\/title>[\s\S]*?<link>([\s\S]*?)<\/link>[\s\S]*?<description>([\s\S]*?)<\/description>[\s\S]*?<\/item>/gi;

  let match;
  while ((match = itemRegex.exec(xml)) !== null && results.length < 8) {
    const title = decodeHtmlEntities(match[1].replace(/<!\[CDATA\[|\]\]>/g, ""));
    const link = decodeHtmlEntities(match[2].replace(/<!\[CDATA\[|\]\]>/g, ""));
    const snippet = decodeHtmlEntities(match[3].replace(/<!\[CDATA\[|\]\]>/g, ""));
    if (title && link) {
      results.push({ title, url: link, snippet });
    }
  }

  return results;
}

export async function runWebSearch(query) {
  const tavilyKey = process.env.TAVILY_API_KEY?.trim();
  if (tavilyKey) {
    const results = await runTavilySearch(query, tavilyKey);
    return { provider: "tavily", query, results };
  }

  try {
    const ddgResults = await runDuckDuckGoSearch(query);
    if (ddgResults.length > 0) {
      return { provider: "duckduckgo", query, results: ddgResults };
    }
  } catch {
    // fall through to Bing RSS
  }

  const bingResults = await runBingRssSearch(query);
  return { provider: "bing-rss", query, results: bingResults };
}

export async function runFetchUrl(rawUrl) {
  const safeUrl = await assertPublicUrl(rawUrl);

  const res = await fetch(safeUrl, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.8",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  // Also check final URL after redirects for SSRF
  if (res.url && res.url !== safeUrl) {
    await assertPublicUrl(res.url);
  }

  if (!res.ok) {
    return { ok: false, status: res.status, error: `HTTP ${res.status}` };
  }

  const contentType = res.headers.get("content-type") || "";
  const rawText = await res.text();
  const text = contentType.includes("html") ? stripHtml(rawText) : rawText.trim();
  const clipped =
    text.length > MAX_FETCH_CHARS
      ? `${text.slice(0, MAX_FETCH_CHARS)}\n...[truncated]`
      : text;

  return {
    ok: true,
    url: res.url || safeUrl,
    contentType,
    content: clipped,
  };
}

export async function executeToolCall(call, chatState, senderName) {
  const name = call.name;
  const args = call.args || {};

  try {
    if (name === "web_search") {
      return await runWebSearch(String(args.query || ""));
    }
    if (name === "get_weather") {
      return await getWeatherForecast({
        location: args.location ? String(args.location) : "",
        locationEn: args.location_en ? String(args.location_en) : "",
        days: args.days ? Number(args.days) : 5,
        includeHourly:
          args.include_hourly === undefined ? true : Boolean(args.include_hourly),
      });
    }
    if (name === "fetch_url") {
      return await runFetchUrl(String(args.url || ""));
    }
    if (name === "read_knowledge_file") {
      return readKnowledgeFile(chatState.chatId, String(args.file_name || ""), {
        query: args.query ? String(args.query) : "",
        offset: args.offset ? Number(args.offset) : 0,
      });
    }
    if (name === "save_note") {
      const text = String(args.text || "").trim();
      if (!text) return { ok: false, error: "Empty note text." };
      addNote(chatState, text, senderName || "Assistant");
      return {
        ok: true,
        saved: text,
        totalNotes: chatState.notes.length,
      };
    }
    if (name === "delete_note") {
      const idx = Number(args.index);
      const removed = deleteNoteByIndex(chatState, idx);
      if (!removed) return { ok: false, error: "Note index not found." };
      return { ok: true, deleted: removed.text };
    }
    if (name === "schedule_reminder") {
      const reminder = addReminder(
        chatState.chatId,
        String(args.text || ""),
        String(args.due_at_iso || ""),
        senderName
      );
      return {
        ok: true,
        text: reminder.text,
        scheduledForLocal: formatLocalDateTime(reminder.dueAtIso),
        dueAtIso: reminder.dueAtIso,
      };
    }
    if (name === "list_reminders") {
      const items = listChatReminders(chatState.chatId).map((r, i) => ({
        index: i + 1,
        text: r.text,
        dueLocal: formatLocalDateTime(r.dueAtIso),
        author: r.author,
      }));
      return { ok: true, reminders: items };
    }
    if (name === "cancel_reminder") {
      const removed = cancelChatReminderByIndex(
        chatState.chatId,
        Number(args.index)
      );
      if (!removed) return { ok: false, error: "Reminder index not found." };
      return {
        ok: true,
        cancelled: removed.text,
        wasDueLocal: formatLocalDateTime(removed.dueAtIso),
      };
    }
    if (name === "drive_list_files") {
      if (!isGoogleConfigured()) {
        return {
          ok: false,
          error:
            "Google Drive/Workspace is not configured on the server yet. Run the OAuth2 setup script (secrets/google-oauth-token.json).",
        };
      }
      const listed = await listProjectFiles({
        type: args.type ? String(args.type) : "all",
        query: args.query ? String(args.query) : "",
      });
      return {
        ok: true,
        authMode: getGoogleAuthMode(),
        ...listed,
        chatLinkedFiles: Array.isArray(chatState.linkedFiles)
          ? chatState.linkedFiles
          : [],
      };
    }
    if (name.startsWith("sheet_")) {
      if (!isSheetsConfigured()) {
        return {
          ok: false,
          error:
            "Google Sheets is not configured on the server yet (configure OAuth2 or Service Account).",
        };
      }
      if (name === "sheet_create") {
        const created = await createSpreadsheet({
          title: String(args.title || ""),
          tabs: Array.isArray(args.tabs) ? args.tabs : [],
          initialRows: Array.isArray(args.initial_rows) ? args.initial_rows : null,
        });
        rememberLinkedFile(chatState, {
          id: created.spreadsheetId,
          title: created.title,
          type: "sheet",
          url: created.url,
        });
        return { ok: true, ...created };
      }

      const targetSheetId =
        extractSpreadsheetId(args.spreadsheet_id) || chatState.sheetId;
      if (!targetSheetId) {
        return {
          ok: false,
          error:
            "No Google Sheet is linked to this chat yet. Create one with sheet_create or link an existing one with /sheet <Google Sheets URL>.",
        };
      }
      if (name === "sheet_get_info") {
        return { ok: true, ...(await getSpreadsheetInfo(targetSheetId)) };
      }
      if (name === "sheet_read") {
        return {
          ok: true,
          ...(await readSheetRange(targetSheetId, String(args.range || "Sheet1"))),
        };
      }
      if (name === "sheet_append_rows") {
        return {
          ok: true,
          ...(await appendSheetRows(
            targetSheetId,
            String(args.sheet_name || "Sheet1"),
            Array.isArray(args.rows) ? args.rows : []
          )),
        };
      }
      if (name === "sheet_update_range") {
        return {
          ok: true,
          ...(await updateSheetRange(
            targetSheetId,
            String(args.range || ""),
            Array.isArray(args.values) ? args.values : []
          )),
        };
      }
      if (name === "sheet_add_tab") {
        return {
          ok: true,
          ...(await addSheetTab(targetSheetId, String(args.title || ""))),
        };
      }
    }
    if (name.startsWith("doc_")) {
      if (!isDocsConfigured()) {
        return {
          ok: false,
          error:
            "Google Docs is not configured on the server yet. Run the OAuth2 setup script (secrets/google-oauth-token.json).",
        };
      }
      if (name === "doc_create") {
        const created = await createDocument({
          title: String(args.title || ""),
          initialContent: args.content ? String(args.content) : "",
        });
        rememberLinkedFile(chatState, {
          id: created.documentId,
          title: created.title,
          type: "doc",
          url: created.url,
        });
        return { ok: true, ...created };
      }

      const targetDocId = extractDocId(args.document_id) || chatState.docId;
      if (!targetDocId) {
        return {
          ok: false,
          error: `No Google Doc is linked to this chat yet. Create one with doc_create (stored in ${getProjectFolderDisplayPath()}) or link one with /doc <Google Docs URL>.`,
        };
      }
      if (name === "doc_read") {
        return { ok: true, ...(await readDocument(targetDocId)) };
      }
      if (name === "doc_append") {
        return {
          ok: true,
          ...(await appendToDocument(targetDocId, String(args.text || ""))),
        };
      }
      if (name === "doc_replace_text") {
        return {
          ok: true,
          ...(await replaceTextInDocument(
            targetDocId,
            String(args.find_text || ""),
            String(args.replace_text ?? ""),
            { matchCase: Boolean(args.match_case) }
          )),
        };
      }
    }
    if (name.startsWith("calendar_")) {
      if (!isCalendarConfigured()) {
        return {
          ok: false,
          error:
            "Google Calendar is not configured on the server yet (complete OAuth2 setup).",
        };
      }
      const targetCalendarId =
        (args.calendar_id ? String(args.calendar_id).trim() : "") ||
        chatState.calendarId ||
        DEFAULT_CALENDAR_ID;

      if (name === "calendar_list_calendars") {
        return { ok: true, ...(await listCalendars()) };
      }
      if (name === "calendar_list_events") {
        return {
          ok: true,
          ...(await listCalendarEvents({
            calendarId: targetCalendarId,
            days: args.days ? Number(args.days) : 7,
            timeMinIso: args.time_min_iso ? String(args.time_min_iso) : "",
            timeMaxIso: args.time_max_iso ? String(args.time_max_iso) : "",
            query: args.query ? String(args.query) : "",
          })),
        };
      }
      if (name === "calendar_create_event") {
        return {
          ok: true,
          ...(await createCalendarEvent({
            calendarId: targetCalendarId,
            summary: String(args.summary || ""),
            startIso: String(args.start_iso || ""),
            endIso: args.end_iso ? String(args.end_iso) : "",
            allDay: Boolean(args.all_day),
            location: args.location ? String(args.location) : "",
            description: args.description ? String(args.description) : "",
            attendees: Array.isArray(args.attendees) ? args.attendees : [],
          })),
        };
      }
      if (name === "calendar_update_event") {
        return {
          ok: true,
          ...(await updateCalendarEvent({
            calendarId: targetCalendarId,
            eventId: String(args.event_id || ""),
            summary: args.summary,
            startIso: args.start_iso,
            endIso: args.end_iso,
            allDay: args.all_day,
            location: args.location,
            description: args.description,
          })),
        };
      }
      if (name === "calendar_delete_event") {
        return {
          ok: true,
          ...(await deleteCalendarEvent({
            calendarId: targetCalendarId,
            eventId: String(args.event_id || ""),
          })),
        };
      }
    }
    if (name === "whatsapp_digest") {
      const hours = args.hours_override ? Number(args.hours_override) : null;
      const payload = await fetchNewMessagesForWatchedGroups(chatState, hours);
      if (!payload.ok) {
        return {
          ok: false,
          error:
            "No WhatsApp groups are currently watched in this chat. Use whatsapp_list_all_groups + whatsapp_watch_groups or /wa_groups.",
        };
      }
      if (!hours) {
        markDigestCheckpoint(chatState, payload.nowUnixSec);
      }
      return {
        ...payload,
        formatGuide: WHATSAPP_SUMMARY_FORMAT_GUIDE,
      };
    }
    if (name === "whatsapp_read_group") {
      return await searchWatchedWhatsAppMessages(chatState, {
        groupQuery: args.group_query || "",
        keyword: args.keyword || "",
        hoursBack: args.hours_back || 168,
      });
    }
    if (name === "whatsapp_list_all_groups") {
      const cfg = ensureChatWhatsAppConfig(chatState);
      const watchedSet = new Set(cfg.watchedGroups.map((g) => g.id));
      const all = await listWhatsAppGroups(chatState.chatId);
      return {
        ok: true,
        totalGroups: all.length,
        groups: all.map((g) => ({
          id: g.id,
          name: g.name,
          lastActiveLocal: g.lastActiveLocal,
          isWatchedInThisChat: watchedSet.has(g.id),
        })),
      };
    }
    if (name === "whatsapp_watch_groups") {
      const list = Array.isArray(args.groups) ? args.groups : [];
      const added = addWatchedGroupsToChat(chatState, list);
      return {
        ok: true,
        addedCount: added.length,
        added,
        totalWatchedInThisChat: chatState.waWatchedGroups.length,
      };
    }
    if (name === "whatsapp_unwatch_groups") {
      const ids = Array.isArray(args.group_ids) ? args.group_ids : [];
      const removedCount = removeWatchedGroupsByIds(chatState, ids);
      return {
        ok: true,
        removedCount,
        totalWatchedInThisChat: chatState.waWatchedGroups.length,
      };
    }
    if (name === "whatsapp_search_all_active_groups") {
      return await searchAllActiveGroupsByKeyword(
        String(args.keyword || ""),
        args.days_back || 7
      );
    }
    return { ok: false, error: `Unknown tool: ${name}` };
  } catch (err) {
    return { ok: false, error: err?.message || "Tool execution failed." };
  }
}
