import dns from "node:dns/promises";
import net from "node:net";
import { Type } from "@google/genai";
import {
  addNote,
  deleteNoteByIndex,
  isAdminChat,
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
import {
  addJob,
  deleteChatJobByIndex,
  listChatJobs,
  runChatJobByIndex,
  toggleChatJobByIndex,
} from "./jobs.js";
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
  controlShellyDevice,
  discoverShellyDevices,
  getShellyLiveStatus,
  listShellyDevices,
  renameShellyDevice,
} from "./shelly.js";
import {
  igniteFireplace,
  isTuyaConfigured,
  loadSavedTuyaState,
  sendTuyaDeviceCommand,
  sendTuyaRemoteCommand,
  syncTuyaDevices,
  triggerTuyaScene,
} from "./tuya.js";
import {
  addToWatchlist,
  callSmartMediaTool,
  listWatchlist,
  removeFromWatchlist,
} from "./smartMedia.js";
import {
  controlSpotifyPlayback,
  getSpotifyStatus,
  playSpotifyOnTv,
  searchSpotifyCandidates,
} from "./spotify.js";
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
    name: "schedule_job",
    description:
      "Create a recurring scheduled agent job (Cron in Asia/Jerusalem) that wakes the bot up automatically to check live data (weather, calendar, WhatsApp, web) and optionally alert the chat only when a condition is met (e.g. 'every day at 18:00 check if it will rain tomorrow in Pardes Hanna and notify only if yes to bring in the laundry').",
    parameters: {
      type: Type.OBJECT,
      properties: {
        name: {
          type: Type.STRING,
          description: "Short display name for the job (e.g. 'התראת גשם לכביסה' or 'סיכום בוקר').",
        },
        cron: {
          type: Type.STRING,
          description:
            "Standard 5-field Cron expression in Asia/Jerusalem timezone: 'minute hour day-of-month month day-of-week' (e.g. '0 18 * * *' = daily 18:00, '30 7 * * 0-4' = Sun-Thu 07:30). Minimum interval is 30 minutes.",
        },
        prompt: {
          type: Type.STRING,
          description:
            "Self-contained instructions for what the bot should check and when to alert (include exact location/calendar/threshold so it needs no prior chat history).",
        },
        only_notify_if_triggered: {
          type: Type.BOOLEAN,
          description:
            "If true (default), stay completely silent unless the condition is met. If false, always send the update at the scheduled time.",
        },
        stop_at: {
          type: Type.STRING,
          description:
            "Optional end date or timestamp after which the job stops automatically. Accepts YYYY-MM-DD (inclusive until 23:59:59 local time, e.g. '2027-01-08') or ISO-8601 timestamp with timezone offset.",
        },
      },
      required: ["name", "cron", "prompt"],
    },
  },
  {
    name: "list_jobs",
    description:
      "List all recurring/conditional scheduled Cron jobs configured for this chat.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "toggle_job",
    description:
      "Enable or pause a recurring scheduled job by its 1-based index from list_jobs.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        index: {
          type: Type.INTEGER,
          description: "1-based job index number from list_jobs.",
        },
        enabled: {
          type: Type.BOOLEAN,
          description: "true to enable/resume, false to pause.",
        },
      },
      required: ["index", "enabled"],
    },
  },
  {
    name: "delete_job",
    description:
      "Permanently delete a recurring scheduled job by its 1-based index from list_jobs.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        index: {
          type: Type.INTEGER,
          description: "1-based job index number to delete.",
        },
      },
      required: ["index"],
    },
  },
  {
    name: "run_job_now",
    description:
      "Trigger a recurring scheduled job immediately to test it right now.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        index: {
          type: Type.INTEGER,
          description: "1-based job index number from list_jobs.",
        },
        ignore_condition: {
          type: Type.BOOLEAN,
          description:
            "Optional: set true to force sending a message even if the condition is not met (default false).",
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
    name: "shelly_discover",
    description:
      "Scan the local LAN Shelly IP range (10.0.0.100-130) to discover all Shelly lights, shutters/covers, LED strips, and boiler relays, and sync their friendly names and rooms from Shelly Cloud.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        sync_cloud: {
          type: Type.BOOLEAN,
          description: "Sync device & room names from Shelly Cloud (default true).",
        },
      },
    },
  },
  {
    name: "shelly_list_devices",
    description:
      "List known local Shelly smart-home devices (name, room, IP, type: cover/switch/light, channels, pulse mode).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Optional room, device name, IP, or category filter (e.g. 'תריסים', 'סלון', 'דוד').",
        },
      },
    },
  },
  {
    name: "shelly_get_status",
    description:
      "Query real-time local LAN status of one, several, or all Shelly smart-home devices (on/off, shutter open %, brightness, live power in Watts).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Optional device name, room, IP, or category (leave empty to check all devices).",
        },
      },
    },
  },
  {
    name: "shelly_control",
    description:
      "Control local Shelly smart-home devices over LAN: lights/switches (on, off, toggle), boiler momentary pushbutton relay (pulse), shutters/covers (open, close, stop, position 0-100 where 0=closed and 100=open), and dimmable LEDs (brightness 0-100).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        device_query: {
          type: Type.STRING,
          description: "Device name, room+name, IP (e.g. '10.0.0.109'), or group (e.g. 'תריסים סלון', 'דוד').",
        },
        action: {
          type: Type.STRING,
          description: "Action: 'on', 'off', 'toggle', 'pulse' (for boiler momentary relay), 'open', 'close', 'stop', 'position', or 'brightness'.",
        },
        channel: {
          type: Type.INTEGER,
          description: "Optional channel index for multi-channel devices (default 0).",
        },
        position: {
          type: Type.INTEGER,
          description: "Shutter target position 0 (closed) to 100 (fully open) when action is 'position'.",
        },
        brightness: {
          type: Type.INTEGER,
          description: "LED brightness 0 to 100 when controlling dimmable lights.",
        },
        timer_sec: {
          type: Type.NUMBER,
          description: "Optional short hardware pulse/auto-off in seconds (do NOT use for multi-minute boiler timers; use duration_minutes instead!).",
        },
        duration_minutes: {
          type: Type.NUMBER,
          description:
            "Optional duration in minutes (e.g. 40 for 'תדליק את הדוד ל-40 דקות' or 'תדליק את האור ל-20 דקות'). Executes now AND schedules a persistent automatic turn-off action at now + duration_minutes (sends a second pulse for momentary pushbutton relays like Boiler, or 'off' for regular lights/switches). Cancellable via cancel_reminder / /delreminder.",
        },
        allow_multiple: {
          type: Type.BOOLEAN,
          description: "Set true ONLY when the user explicitly asks to control multiple devices at once (e.g. 'close all shutters' or 'turn off all lights'). Default false.",
        },
      },
      required: ["device_query", "action"],
    },
  },
  {
    name: "shelly_rename_device",
    description:
      "Assign or update a custom Hebrew/English friendly name, room, or pulse-relay flag for a local Shelly device in persistent storage.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        device_query: {
          type: Type.STRING,
          description: "Exact IP or current name of the Shelly device to update.",
        },
        new_name: {
          type: Type.STRING,
          description: "New friendly display name (e.g. 'דוד', 'תריס סלון').",
        },
        new_room: {
          type: Type.STRING,
          description: "Optional room name (e.g. 'סלון', 'מטבח').",
        },
        is_pulse: {
          type: Type.BOOLEAN,
          description: "Optional: mark true if this switch acts as a momentary pushbutton relay (like the boiler).",
        },
      },
      required: ["device_query"],
    },
  },
  {
    name: "tuya_sync",
    description:
      "Sync all Tuya Cloud Tap-to-Run scenes, IR/RF universal remotes (fireplace/קמין, pergola/פרגולה, outdoor fan/מאוורר), button keys, and smart devices.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "tuya_list",
    description:
      "List all synced Tuya Tap-to-Run scenes, IR/RF virtual remotes (with their available button keys), and devices.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "tuya_fireplace_ignite",
    description:
      "Turn ON the fireplace (קמין) using the multi-attempt ignition sequence: triggers immediately, then repeats automatically every 45 seconds in the background. Default is 2 attempts (0s, +45s); pass attempts=3 if the user asks 'תדליק את הקמין 3 פעמים' (0s, +45s, +90s), or attempts=1 for a single press. Optionally schedule automatic turn-off after auto_off_minutes.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        attempts: {
          type: Type.INTEGER,
          description: "Total ignition presses to send (1 to 5, default 2).",
        },
        interval_sec: {
          type: Type.INTEGER,
          description: "Seconds to wait between ignition presses (default 45).",
        },
        auto_off_minutes: {
          type: Type.NUMBER,
          description:
            "Optional: automatically schedule 'turn off fireplace' after N minutes.",
        },
      },
    },
  },
  {
    name: "tuya_run_scene",
    description:
      "Trigger a Tuya Tap-to-Run scene by scene_id or name (ideal for RF/IR scenes like turning on/off the fireplace, adjusting fireplace temperature, opening/closing/stopping the pergola, or adjusting the outdoor porch fan).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        scene_query: {
          type: Type.STRING,
          description: "Scene ID or scene name from the Tuya directory.",
        },
        times: {
          type: Type.INTEGER,
          description:
            "Optional number of times to trigger the scene (1 to 5, default 1 — useful for stepping temperature or fan speed up/down multiple times).",
        },
        auto_off_minutes: {
          type: Type.NUMBER,
          description:
            "Optional: schedule automatic turn-off scene after N minutes (e.g. turning on the fireplace for 45 minutes automatically schedules 'turn off fireplace' at now + 45m).",
        },
      },
      required: ["scene_query"],
    },
  },
  {
    name: "schedule_smart_home_action",
    description:
      "Schedule a delayed one-time Shelly or Tuya smart-home action to run automatically at a future time or after N minutes (e.g. 'turn off the boiler in 40 minutes', 'close all shutters in 30 minutes', 'turn off fireplace at 23:00'). Persisted to disk and cancellable via /delreminder.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        description: {
          type: Type.STRING,
          description: "Short Hebrew description shown in /reminders and when executed (e.g. 'כיבוי אוטומטי: דוד').",
        },
        delay_minutes: {
          type: Type.NUMBER,
          description: "Run after N minutes from now (provide either delay_minutes or due_at_iso).",
        },
        due_at_iso: {
          type: Type.STRING,
          description: "Exact ISO-8601 timestamp with timezone offset when to execute (provide either delay_minutes or due_at_iso).",
        },
        provider: {
          type: Type.STRING,
          description: "'shelly' or 'tuya_scene'.",
        },
        device_query: {
          type: Type.STRING,
          description: "For provider='shelly': target Shelly IP or name (e.g. '10.0.0.109').",
        },
        action: {
          type: Type.STRING,
          description: "For provider='shelly': 'on', 'off', 'toggle', 'pulse', 'open', 'close', 'stop', 'position'.",
        },
        position: {
          type: Type.INTEGER,
          description: "Optional shutter position 0-100 for provider='shelly' with action='position'.",
        },
        allow_multiple: {
          type: Type.BOOLEAN,
          description: "Optional allow_multiple flag for provider='shelly'.",
        },
        scene_query: {
          type: Type.STRING,
          description: "For provider='tuya_scene': scene_id or scene name (e.g. 'turn off fireplace').",
        },
      },
      required: ["description", "provider"],
    },
  },
  {
    name: "media_search",
    description:
      "Search movies and TV series via smart-media (typo-tolerant; supports English and Hebrew queries via Cinemeta + IMDb + TMDB). Returns IMDb IDs, titles, years, and media types.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Movie or series name to search for.",
        },
        media_type: {
          type: Type.STRING,
          description: "Optional filter: 'all' (default), 'movie', or 'series'.",
        },
        limit: {
          type: Type.INTEGER,
          description: "Max results (1-20, default 8).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "media_play",
    description:
      "Start streaming a movie or TV episode directly on the living-room Samsung QE65Q80T TV via smart-media (4K HDR, Hebrew subtitles, Wake-on-LAN, smart resume, auto next-episode for series). Provide either query or imdb_id.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Movie or series title to search and play (if imdb_id is omitted).",
        },
        imdb_id: {
          type: Type.STRING,
          description: "Exact IMDb ID starting with 'tt' (e.g. 'tt1375666').",
        },
        media_type: {
          type: Type.STRING,
          description: "'auto' (default), 'movie', or 'series'.",
        },
        season: {
          type: Type.INTEGER,
          description: "Optional season number for TV series (omit to auto-pick Continue Watching episode).",
        },
        episode: {
          type: Type.INTEGER,
          description: "Optional episode number for TV series.",
        },
        resume: {
          type: Type.BOOLEAN,
          description: "Resume from saved position if available (default true).",
        },
        resolution: {
          type: Type.STRING,
          description: "Optional resolution preference: 'any' (default), '2160p', or '1080p'.",
        },
        subtitle_mode: {
          type: Type.STRING,
          description: "'auto' (default — downloads best Hebrew subtitles) or 'none'.",
        },
      },
    },
  },
  {
    name: "media_continue_watching",
    description:
      "Get the household's Continue Watching list from smart-media (including synced Stremio history), with next-episode availability, release dates, and saved playback positions.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        include_caught_up: {
          type: Type.BOOLEAN,
          description: "Include series with no new aired episodes yet (default false).",
        },
      },
    },
  },
  {
    name: "media_recommendations",
    description:
      "Get personalized movie/series recommendations based on household watch history plus trending movies from smart-media.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "media_series_episodes",
    description:
      "Get series info, IMDb rating, description, seasons, and episode list (with release dates and aired status) by IMDb ID.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        imdb_id: {
          type: Type.STRING,
          description: "IMDb ID starting with 'tt' (get it from media_search first if needed).",
        },
        season: {
          type: Type.INTEGER,
          description: "Optional season number to filter episodes.",
        },
      },
      required: ["imdb_id"],
    },
  },
  {
    name: "media_tv_status",
    description:
      "Get live Samsung TV status, TorrServer P2P engine status, currently playing title, timestamp position, subtitles, and telemetry.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "media_control",
    description:
      "Control active TV playback on smart-media: play (resume), pause, stop (cleans NUC RAM & saves position), or seek (delta seconds like +30/-30 or absolute seconds).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          description: "'play', 'pause', 'stop', or 'seek'.",
        },
        delta: {
          type: Type.NUMBER,
          description: "Relative seek offset in seconds (e.g. 60 or -30) when action='seek'.",
        },
        seconds: {
          type: Type.NUMBER,
          description: "Absolute target timestamp in seconds when action='seek'.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "media_subtitles",
    description:
      "Switch subtitles ('heb', 'eng', 'none'), pick another subtitle version (index), adjust subtitle timing offset (+/- seconds), or run automatic audio-to-subtitle sync during TV playback.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        language: {
          type: Type.STRING,
          description: "'heb', 'eng', or 'none' (omit if only adjusting offset or auto_sync).",
        },
        index: {
          type: Type.INTEGER,
          description: "0-based subtitle candidate index within that language (0 = top ranked, 1 = second, etc.).",
        },
        offset_sec: {
          type: Type.NUMBER,
          description: "Absolute subtitle timing offset in seconds.",
        },
        offset_delta: {
          type: Type.NUMBER,
          description: "Relative subtitle shift in seconds (e.g. +0.5 or -1.0).",
        },
        auto_sync: {
          type: Type.BOOLEAN,
          description: "Set true to automatically align subtitles to live audio speech.",
        },
      },
    },
  },
  {
    name: "media_tv_power",
    description:
      "Power control for the living-room Samsung TV via smart-media: 'wake' (Wake-on-LAN), 'power_off' (stops playback & turns TV off), or 'soft_reboot' (resets Tizen & HDMI-eARC audio).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          description: "'wake', 'power_off', or 'soft_reboot'.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "media_download",
    description:
      "Pre-download a movie or TV episode to the NUC local library via smart-media (`download_to_server`) for instant, buffer-free Q80T playback later (automatically skips/cancels if already present locally). Provide either query or imdb_id.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Movie or series title to search & download if imdb_id is omitted.",
        },
        imdb_id: {
          type: Type.STRING,
          description: "Exact IMDb ID starting with 'tt'.",
        },
        media_type: {
          type: Type.STRING,
          description: "'auto' (default), 'movie', or 'series'.",
        },
        season: {
          type: Type.INTEGER,
          description: "Optional season number for TV series.",
        },
        episode: {
          type: Type.INTEGER,
          description: "Optional episode number for TV series.",
        },
        resolution: {
          type: Type.STRING,
          description: "Optional resolution filter: 'any' (default), '2160p', or '1080p'.",
        },
      },
    },
  },
  {
    name: "media_downloads_status",
    description:
      "Get status and progress of active and recent smart-media server downloads plus free disk space on the NUC (`get_downloads`).",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "media_download_cancel",
    description:
      "Cancel an active smart-media download job or remove a finished/failed job from the downloads list by job_id (get job_id from media_downloads_status first).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        job_id: {
          type: Type.STRING,
          description: "Download job ID to cancel or clear.",
        },
      },
      required: ["job_id"],
    },
  },
  {
    name: "media_local_library",
    description:
      "List verified local movies and TV episodes already downloaded and ready for instant Q80T playback on the NUC (`list_local_library`).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        media_type: {
          type: Type.STRING,
          description: "Optional filter: 'all' (default), 'movie', or 'series'.",
        },
      },
    },
  },
  {
    name: "media_earc_diagnose",
    description:
      "Diagnose and optionally reset HDMI-eARC audio on the Samsung QE65Q80T TV via smart-media (`diagnose_earc`). Always prefer dry_run=true for read-only diagnostics unless the user explicitly asks to perform an eARC reset.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        soft_reset: {
          type: Type.BOOLEAN,
          description: "If true, perform an active eARC / TV soft reset (only when user explicitly requests fixing/resetting audio).",
        },
        strategy: {
          type: Type.STRING,
          description: "Optional eARC reset strategy supported by smart-media.",
        },
        dry_run: {
          type: Type.BOOLEAN,
          description: "If true, run non-intrusive diagnostic check without sending reset commands to the TV.",
        },
      },
    },
  },
  {
    name: "media_watchlist_add",
    description:
      "Save a movie or TV series to the household's persistent Watchlist ('רשימת צפייה') for later viewing. Automatically resolves IMDb ID, official title, and year via smart-media.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Movie or series title to save (e.g. 'Dune Part Two' or 'Severance').",
        },
        imdb_id: {
          type: Type.STRING,
          description: "Optional exact IMDb ID if already known.",
        },
        media_type: {
          type: Type.STRING,
          description: "Optional: 'auto' (default), 'movie', or 'series'.",
        },
        note: {
          type: Type.STRING,
          description: "Optional short note (e.g. 'המלצה מאיתי', 'לצפות עם הילדים').",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "media_watchlist_list",
    description:
      "List all movies and TV series saved in the household's Watchlist ('רשימת צפייה').",
    parameters: {
      type: Type.OBJECT,
      properties: {
        media_type: {
          type: Type.STRING,
          description: "Optional filter: 'all' (default), 'movie', or 'series'.",
        },
      },
    },
  },
  {
    name: "media_watchlist_remove",
    description:
      "Remove a movie or TV series from the household's Watchlist by its 1-based index, title, or IMDb ID.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        index: {
          type: Type.INTEGER,
          description: "1-based index from media_watchlist_list.",
        },
        query: {
          type: Type.STRING,
          description: "Title (or partial title) to remove.",
        },
        imdb_id: {
          type: Type.STRING,
          description: "Exact IMDb ID to remove.",
        },
      },
    },
  },
  {
    name: "spotify_search",
    description:
      "Search Spotify and present up to 5 clickable track options (Telegram inline buttons) for the user to choose from — ideal when the user wants to browse/pick a version, OR when the user gave a lyric snippet / partial description and 2-5 candidate songs could match (pass `queries` with the candidate 'Song Artist' strings).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: "Single Spotify search query (when searching by one title/artist).",
        },
        queries: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description:
            "Optional list of 2-5 candidate 'Song Artist' queries (e.g. from lyrics identification) to resolve into clickable Spotify buttons.",
        },
        mode: {
          type: Type.STRING,
          description: "'play' (default — user wants to play now) or 'queue' (user wants to add to queue).",
        },
        limit: {
          type: Type.INTEGER,
          description: "Max options to return (1-5, default 5).",
        },
      },
    },
  },
  {
    name: "spotify_play_on_tv",
    description:
      "All-in-one music playback on the living-room Samsung Q80T TV via Spotify: automatically wakes the TV if off, launches the Spotify app on the TV, searches Spotify, and plays via a 1-song private playlist so Spotify's native Autoplay picks subsequent songs. If the search is ambiguous across multiple artists, automatically returns `needsChoice: true` with ranked `options` (Telegram adds clickable inline buttons).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description:
            "Song title (and optionally artist), artist name, album name, or playlist name in Hebrew or English (e.g. 'Bohemian Rhapsody Queen', 'עידן רייכל ממעמקים').",
        },
        type: {
          type: Type.STRING,
          description:
            "What to search & play: 'track' (default — specific song), 'artist', 'album', or 'playlist'.",
        },
        spotify_uri: {
          type: Type.STRING,
          description:
            "Optional exact Spotify URI (e.g. 'spotify:track:...') if already known.",
        },
        volume: {
          type: Type.INTEGER,
          description: "Optional TV Spotify volume 0-100.",
        },
        shuffle: {
          type: Type.BOOLEAN,
          description: "Optional shuffle toggle (useful for playlists/albums).",
        },
        confirm_if_ambiguous: {
          type: Type.BOOLEAN,
          description:
            "Default true: return clickable options instead of guessing if multiple artists match. Set false only if the user explicitly chose one or asked to just play the top match.",
        },
      },
    },
  },
  {
    name: "spotify_control",
    description:
      "Control active Spotify playback on the TV (or active Spotify Connect device): pause, play/resume, next track, previous track, set volume (0-100), toggle shuffle, or add a song to the playback queue.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        action: {
          type: Type.STRING,
          description:
            "'pause', 'play', 'next', 'previous', 'volume', 'shuffle_on', 'shuffle_off', or 'queue'.",
        },
        volume: {
          type: Type.INTEGER,
          description: "Volume level 0-100 when action='volume'.",
        },
        query: {
          type: Type.STRING,
          description: "Song name to search and add to queue when action='queue'.",
        },
        spotify_uri: {
          type: Type.STRING,
          description: "Optional exact Spotify track URI when action='queue'.",
        },
        confirm_if_ambiguous: {
          type: Type.BOOLEAN,
          description:
            "Default true for action='queue': return clickable options if multiple artists match.",
        },
      },
      required: ["action"],
    },
  },
  {
    name: "spotify_status",
    description:
      "Check what is currently playing on Spotify and list available Spotify Connect devices (including the Samsung TV).",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: "tuya_ir_send",
    description:
      "Send a button press to a Tuya IR/RF virtual remote (e.g. fireplace/קמין, pergola/פרגולה, outdoor fan/מאוורר).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        remote_query: {
          type: Type.STRING,
          description: "Remote ID or remote name from the Tuya directory.",
        },
        key_query: {
          type: Type.STRING,
          description: "Button key_id or key_name on that remote (e.g. 'power', 'open', 'close', 'fan_speed').",
        },
      },
      required: ["remote_query", "key_query"],
    },
  },
  {
    name: "tuya_device_command",
    description:
      "Send standard control commands (code/value pairs) to a regular Tuya smart device.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        device_query: {
          type: Type.STRING,
          description: "Device ID or device name.",
        },
        commands: {
          type: Type.ARRAY,
          description: "Array of { code, value } command objects.",
          items: {
            type: Type.OBJECT,
            properties: {
              code: { type: Type.STRING },
              value: { type: Type.STRING },
            },
            required: ["code", "value"],
          },
        },
      },
      required: ["device_query", "commands"],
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
      const admin = isAdminChat(chatState.chatId);
      const items = listChatReminders(chatState.chatId, { allChats: admin }).map(
        (r, i) => ({
          index: i + 1,
          type: r.action ? "scheduled_action" : "reminder",
          text: r.text,
          dueLocal: formatLocalDateTime(r.dueAtIso),
          author: r.author,
          ...(admin ? { chatId: r.chatId, chatTitle: r.chatTitle } : {}),
        })
      );
      return {
        ok: true,
        scope: admin ? "all_chats" : "current_chat",
        reminders: items,
      };
    }
    if (name === "cancel_reminder") {
      const admin = isAdminChat(chatState.chatId);
      const removed = cancelChatReminderByIndex(
        chatState.chatId,
        Number(args.index),
        { allChats: admin }
      );
      if (!removed) return { ok: false, error: "Reminder index not found." };
      return {
        ok: true,
        cancelled: removed.text,
        wasDueLocal: formatLocalDateTime(removed.dueAtIso),
      };
    }
    if (name === "schedule_job") {
      const job = addJob(chatState.chatId, {
        name: String(args.name || ""),
        cron: String(args.cron || ""),
        prompt: String(args.prompt || ""),
        onlyNotifyIfTriggered:
          args.only_notify_if_triggered === undefined
            ? true
            : Boolean(args.only_notify_if_triggered),
        stopAt: args.stop_at ? String(args.stop_at) : null,
        author: senderName,
      });
      return {
        ok: true,
        id: job.id,
        name: job.name,
        cron: job.cron,
        onlyNotifyIfTriggered: job.onlyNotifyIfTriggered,
        stopAtLocal: job.stopAtLocal,
        nextRunLocal: job.nextRunLocal,
      };
    }
    if (name === "list_jobs") {
      const admin = isAdminChat(chatState.chatId);
      const items = listChatJobs(chatState.chatId, { allChats: admin }).map(
        (j, i) => ({
          index: i + 1,
          name: j.name,
          cron: j.cron,
          enabled: j.enabled,
          expired: j.expired,
          onlyNotifyIfTriggered: j.onlyNotifyIfTriggered,
          stopAtLocal: j.stopAtLocal,
          nextRunLocal: j.nextRunLocal,
          lastRunLocal: j.lastRunAt ? formatLocalDateTime(j.lastRunAt) : null,
          lastStatus: j.lastStatus,
          prompt: j.prompt,
          ...(admin ? { chatId: j.chatId, chatTitle: j.chatTitle } : {}),
        })
      );
      return {
        ok: true,
        scope: admin ? "all_chats" : "current_chat",
        jobs: items,
      };
    }
    if (name === "toggle_job") {
      const admin = isAdminChat(chatState.chatId);
      const updated = toggleChatJobByIndex(
        chatState.chatId,
        Number(args.index),
        Boolean(args.enabled),
        { allChats: admin }
      );
      if (!updated) return { ok: false, error: "Job index not found." };
      return {
        ok: true,
        name: updated.name,
        enabled: updated.enabled,
        nextRunLocal: updated.nextRunLocal,
      };
    }
    if (name === "delete_job") {
      const admin = isAdminChat(chatState.chatId);
      const removed = deleteChatJobByIndex(
        chatState.chatId,
        Number(args.index),
        { allChats: admin }
      );
      if (!removed) return { ok: false, error: "Job index not found." };
      return { ok: true, deleted: removed.name, cron: removed.cron };
    }
    if (name === "run_job_now") {
      const admin = isAdminChat(chatState.chatId);
      const res = await runChatJobByIndex(chatState.chatId, Number(args.index), {
        ignoreCondition: Boolean(args.ignore_condition),
        existingChatState: chatState,
        allChats: admin,
      });
      if (!res) return { ok: false, error: "Job index not found." };
      return res;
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
    if (name === "shelly_discover") {
      return await discoverShellyDevices({
        syncCloud: args.sync_cloud === undefined ? true : Boolean(args.sync_cloud),
      });
    }
    if (name === "shelly_list_devices") {
      return await listShellyDevices({
        query: args.query ? String(args.query) : "",
      });
    }
    if (name === "shelly_get_status") {
      return await getShellyLiveStatus({
        query: args.query ? String(args.query) : "",
      });
    }
    if (name === "shelly_control") {
      const durationMin =
        args.duration_minutes !== undefined && Number(args.duration_minutes) > 0
          ? Number(args.duration_minutes)
          : null;

      const res = await controlShellyDevice({
        deviceQuery: String(args.device_query || ""),
        action: String(args.action || ""),
        channel: args.channel !== undefined ? Number(args.channel) : 0,
        position: args.position !== undefined ? Number(args.position) : null,
        brightness: args.brightness !== undefined ? Number(args.brightness) : null,
        // Never pass long multi-minute timers to hardware toggle_after when duration_minutes handles it persistently
        timerSec:
          !durationMin && args.timer_sec !== undefined ? Number(args.timer_sec) : null,
        allowMultiple: Boolean(args.allow_multiple),
      });

      if (res.ok && durationMin && Array.isArray(res.results) && res.results.length > 0) {
        const dueAtIso = new Date(Date.now() + durationMin * 60 * 1000).toISOString();
        const scheduledOff = [];
        for (const item of res.results) {
          if (!item.ok) continue;
          const followUpAction = item.isPulse ? "pulse" : "off";
          const desc = `כיבוי אוטומטי: ${item.name} (${durationMin} דק׳)`;
          const rem = addReminder(chatState.chatId, desc, dueAtIso, senderName, {
            action: {
              type: "shelly_control",
              params: {
                deviceQuery: item.ip,
                action: followUpAction,
                channel: item.channel ?? 0,
              },
            },
          });
          scheduledOff.push({
            device: item.name,
            ip: item.ip,
            followUpAction,
            dueLocal: formatLocalDateTime(rem.dueAtIso),
          });
        }
        return {
          ...res,
          autoOffMinutes: durationMin,
          scheduledAutoOff: scheduledOff,
        };
      }
      return res;
    }
    if (name === "shelly_rename_device") {
      return await renameShellyDevice({
        deviceQuery: String(args.device_query || ""),
        newName: args.new_name ? String(args.new_name) : "",
        newRoom: args.new_room ? String(args.new_room) : "",
        isPulse: args.is_pulse !== undefined ? Boolean(args.is_pulse) : undefined,
      });
    }
    if (name === "tuya_sync") {
      return await syncTuyaDevices();
    }
    if (name === "tuya_list") {
      if (!isTuyaConfigured()) {
        return { ok: false, error: "Tuya is not configured in .env yet." };
      }
      const state = loadSavedTuyaState();
      return { ok: true, ...state };
    }
    if (name === "tuya_fireplace_ignite") {
      const res = await igniteFireplace({
        attempts: args.attempts !== undefined ? Number(args.attempts) : undefined,
        intervalSec:
          args.interval_sec !== undefined ? Number(args.interval_sec) : null,
      });
      const autoOffMin =
        args.auto_off_minutes !== undefined && Number(args.auto_off_minutes) > 0
          ? Number(args.auto_off_minutes)
          : null;
      if (res.ok && autoOffMin) {
        const dueAtIso = new Date(Date.now() + autoOffMin * 60 * 1000).toISOString();
        const rem = addReminder(
          chatState.chatId,
          `כיבוי אוטומטי: קמין (${autoOffMin} דק׳)`,
          dueAtIso,
          senderName,
          {
            action: {
              type: "tuya_run_scene",
              params: { sceneQuery: "turn off fireplace" },
            },
          }
        );
        return {
          ...res,
          autoOffMinutes: autoOffMin,
          scheduledAutoOff: {
            scene: "turn off fireplace",
            dueLocal: formatLocalDateTime(rem.dueAtIso),
          },
        };
      }
      return res;
    }
    if (name === "tuya_run_scene") {
      const res = await triggerTuyaScene(String(args.scene_query || ""), {
        times: args.times !== undefined ? Number(args.times) : null,
      });
      const autoOffMin =
        args.auto_off_minutes !== undefined && Number(args.auto_off_minutes) > 0
          ? Number(args.auto_off_minutes)
          : null;
      if (res.ok && autoOffMin) {
        const triggeredLower = String(res.triggered || "").toLowerCase();
        const offScene = triggeredLower.includes("fireplace")
          ? "turn off fireplace"
          : triggeredLower.includes("fan")
            ? "turn off the porch fan"
            : triggeredLower.includes("pergola")
              ? "close the pergola"
              : "";
        if (offScene) {
          const dueAtIso = new Date(Date.now() + autoOffMin * 60 * 1000).toISOString();
          const rem = addReminder(
            chatState.chatId,
            `כיבוי אוטומטי: ${res.triggered} → ${offScene} (${autoOffMin} דק׳)`,
            dueAtIso,
            senderName,
            {
              action: {
                type: "tuya_run_scene",
                params: { sceneQuery: offScene },
              },
            }
          );
          return {
            ...res,
            autoOffMinutes: autoOffMin,
            scheduledAutoOff: {
              scene: offScene,
              dueLocal: formatLocalDateTime(rem.dueAtIso),
            },
          };
        }
      }
      return res;
    }
    if (name === "schedule_smart_home_action") {
      const delayMin =
        args.delay_minutes !== undefined ? Number(args.delay_minutes) : null;
      let dueAtIso = args.due_at_iso ? String(args.due_at_iso).trim() : "";
      if (!dueAtIso && delayMin && delayMin > 0) {
        dueAtIso = new Date(Date.now() + delayMin * 60 * 1000).toISOString();
      }
      if (!dueAtIso) {
        return {
          ok: false,
          error: "Provide either delay_minutes (>0) or due_at_iso.",
        };
      }
      const provider = String(args.provider || "").trim().toLowerCase();
      let actionPayload;
      if (provider === "shelly") {
        actionPayload = {
          type: "shelly_control",
          params: {
            deviceQuery: String(args.device_query || ""),
            action: String(args.action || ""),
            position: args.position !== undefined ? Number(args.position) : null,
            allowMultiple: Boolean(args.allow_multiple),
          },
        };
      } else if (provider === "tuya_scene") {
        actionPayload = {
          type: "tuya_run_scene",
          params: {
            sceneQuery: String(args.scene_query || ""),
          },
        };
      } else {
        return { ok: false, error: "provider must be 'shelly' or 'tuya_scene'." };
      }

      const rem = addReminder(
        chatState.chatId,
        String(args.description || "פעולת בית חכם מתוזמנת"),
        dueAtIso,
        senderName,
        { action: actionPayload }
      );
      return {
        ok: true,
        description: rem.text,
        scheduledForLocal: formatLocalDateTime(rem.dueAtIso),
        dueAtIso: rem.dueAtIso,
      };
    }
    if (name === "media_search") {
      return await callSmartMediaTool("search_media", {
        query: String(args.query || ""),
        media_type: args.media_type ? String(args.media_type) : "all",
        limit: args.limit ? Number(args.limit) : 8,
      });
    }
    if (name === "media_play") {
      const payload = {};
      if (args.query) payload.query = String(args.query);
      if (args.imdb_id) payload.imdb_id = String(args.imdb_id);
      if (args.media_type) payload.media_type = String(args.media_type);
      if (args.season !== undefined) payload.season = Number(args.season);
      if (args.episode !== undefined) payload.episode = Number(args.episode);
      if (args.resume !== undefined) payload.resume = Boolean(args.resume);
      if (args.resolution) payload.resolution = String(args.resolution);
      if (args.subtitle_mode) payload.subtitle_mode = String(args.subtitle_mode);
      return await callSmartMediaTool("play_on_tv", payload);
    }
    if (name === "media_continue_watching") {
      return await callSmartMediaTool("get_continue_watching", {
        include_caught_up: Boolean(args.include_caught_up),
      });
    }
    if (name === "media_recommendations") {
      return await callSmartMediaTool("get_recommendations", {});
    }
    if (name === "media_series_episodes") {
      const payload = { imdb_id: String(args.imdb_id || "") };
      if (args.season !== undefined) payload.season = Number(args.season);
      return await callSmartMediaTool("get_series_episodes", payload);
    }
    if (name === "media_tv_status") {
      return await callSmartMediaTool("get_tv_status", {});
    }
    if (name === "media_control") {
      const payload = { action: String(args.action || "") };
      if (args.delta !== undefined) payload.delta = Number(args.delta);
      if (args.seconds !== undefined) payload.seconds = Number(args.seconds);
      return await callSmartMediaTool("control_tv_playback", payload);
    }
    if (name === "media_subtitles") {
      const payload = {};
      if (args.language) payload.language = String(args.language);
      if (args.index !== undefined) payload.index = Number(args.index);
      if (args.offset_sec !== undefined) payload.offset_sec = Number(args.offset_sec);
      if (args.offset_delta !== undefined) payload.offset_delta = Number(args.offset_delta);
      if (args.auto_sync !== undefined) payload.auto_sync = Boolean(args.auto_sync);
      return await callSmartMediaTool("set_subtitles", payload);
    }
    if (name === "media_tv_power") {
      return await callSmartMediaTool("tv_power", {
        action: String(args.action || ""),
      });
    }
    if (name === "media_download") {
      const payload = {};
      if (args.query) payload.query = String(args.query);
      if (args.imdb_id) payload.imdb_id = String(args.imdb_id);
      if (args.media_type) payload.media_type = String(args.media_type);
      if (args.season !== undefined) payload.season = Number(args.season);
      if (args.episode !== undefined) payload.episode = Number(args.episode);
      if (args.resolution) payload.resolution = String(args.resolution);
      return await callSmartMediaTool("download_to_server", payload);
    }
    if (name === "media_downloads_status") {
      return await callSmartMediaTool("get_downloads", {});
    }
    if (name === "media_download_cancel") {
      return await callSmartMediaTool("cancel_download", {
        job_id: String(args.job_id || ""),
      });
    }
    if (name === "media_local_library") {
      const payload = {};
      if (args.media_type) payload.media_type = String(args.media_type);
      return await callSmartMediaTool("list_local_library", payload);
    }
    if (name === "media_earc_diagnose") {
      const payload = {};
      if (args.soft_reset !== undefined) payload.soft_reset = Boolean(args.soft_reset);
      if (args.strategy) payload.strategy = String(args.strategy);
      if (args.dry_run !== undefined) payload.dry_run = Boolean(args.dry_run);
      return await callSmartMediaTool("diagnose_earc", payload);
    }
    if (name === "media_watchlist_add") {
      return await addToWatchlist({
        query: String(args.query || ""),
        imdbId: args.imdb_id ? String(args.imdb_id) : "",
        mediaType: args.media_type ? String(args.media_type) : "auto",
        note: args.note ? String(args.note) : "",
        addedBy: senderName,
      });
    }
    if (name === "media_watchlist_list") {
      return listWatchlist({
        mediaType: args.media_type ? String(args.media_type) : "all",
      });
    }
    if (name === "media_watchlist_remove") {
      return removeFromWatchlist({
        index: args.index !== undefined ? Number(args.index) : null,
        query: args.query ? String(args.query) : "",
        imdbId: args.imdb_id ? String(args.imdb_id) : "",
      });
    }
    if (name === "spotify_search") {
      return await searchSpotifyCandidates({
        query: args.query ? String(args.query) : "",
        queries: Array.isArray(args.queries) ? args.queries : [],
        mode: args.mode ? String(args.mode) : "play",
        limit: args.limit !== undefined ? Number(args.limit) : 5,
      });
    }
    if (name === "spotify_play_on_tv") {
      return await playSpotifyOnTv({
        query: args.query ? String(args.query) : "",
        type: args.type ? String(args.type) : "track",
        spotifyUri: args.spotify_uri ? String(args.spotify_uri) : "",
        volume: args.volume !== undefined ? Number(args.volume) : null,
        shuffle: args.shuffle !== undefined ? Boolean(args.shuffle) : null,
        confirmIfAmbiguous:
          args.confirm_if_ambiguous === undefined ? true : Boolean(args.confirm_if_ambiguous),
      });
    }
    if (name === "spotify_control") {
      return await controlSpotifyPlayback({
        action: String(args.action || ""),
        volume: args.volume !== undefined ? Number(args.volume) : null,
        query: args.query ? String(args.query) : "",
        spotifyUri: args.spotify_uri ? String(args.spotify_uri) : "",
        confirmIfAmbiguous:
          args.confirm_if_ambiguous === undefined ? true : Boolean(args.confirm_if_ambiguous),
      });
    }
    if (name === "spotify_status") {
      return await getSpotifyStatus();
    }
    if (name === "tuya_ir_send") {
      return await sendTuyaRemoteCommand({
        remoteQuery: String(args.remote_query || ""),
        keyQuery: String(args.key_query || ""),
      });
    }
    if (name === "tuya_device_command") {
      const parsedCommands = (Array.isArray(args.commands) ? args.commands : []).map(
        (c) => {
          let val = c.value;
          if (val === "true") val = true;
          else if (val === "false") val = false;
          else if (typeof val === "string" && /^-?\d+(\.\d+)?$/.test(val)) val = Number(val);
          return { code: String(c.code || ""), value: val };
        }
      );
      return await sendTuyaDeviceCommand({
        deviceQuery: String(args.device_query || ""),
        commands: parsedCommands,
      });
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
