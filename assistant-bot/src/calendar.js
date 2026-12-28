import { googleApiRequest, isGoogleConfigured } from "./googleAuth.js";
import { TIMEZONE } from "./reminders.js";

const CALENDAR_BASE = "https://www.googleapis.com/calendar/v3";
export const DEFAULT_CALENDAR_ID =
  (process.env.GOOGLE_CALENDAR_ID || "primary").trim() || "primary";

export function isCalendarConfigured() {
  return isGoogleConfigured();
}

function formatDateLocal(isoOrDate, allDay = false) {
  if (!isoOrDate) return "";
  if (allDay || /^\d{4}-\d{2}-\d{2}$/.test(isoOrDate)) {
    const d = new Date(`${isoOrDate.slice(0, 10)}T12:00:00Z`);
    if (Number.isNaN(d.getTime())) return isoOrDate;
    return new Intl.DateTimeFormat("he-IL", {
      timeZone: "UTC",
      weekday: "short",
      day: "2-digit",
      month: "2-digit",
    }).format(d);
  }
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return isoOrDate;
  return new Intl.DateTimeFormat("he-IL", {
    timeZone: TIMEZONE,
    weekday: "short",
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(d);
}

function nextDateStr(yyyyMmDd) {
  const d = new Date(`${yyyyMmDd}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return yyyyMmDd;
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export function buildEventTimePayload({ startIso, endIso = "", allDay = false }) {
  const cleanStart = String(startIso || "").trim();
  if (!cleanStart) {
    throw new Error("start_iso is required.");
  }

  const isDateOnly = allDay || /^\d{4}-\d{2}-\d{2}$/.test(cleanStart);
  if (isDateOnly) {
    const startDate = cleanStart.slice(0, 10);
    let endDate = endIso ? String(endIso).trim().slice(0, 10) : "";
    if (!endDate || endDate <= startDate) {
      endDate = nextDateStr(startDate);
    }
    return {
      start: { date: startDate },
      end: { date: endDate },
    };
  }

  const startTs = Date.parse(cleanStart);
  if (Number.isNaN(startTs)) {
    throw new Error(`Invalid start_iso format: "${cleanStart}"`);
  }

  let endStr = String(endIso || "").trim();
  if (!endStr) {
    // Default duration: 1 hour
    endStr = new Date(startTs + 60 * 60 * 1000).toISOString();
  } else if (Number.isNaN(Date.parse(endStr))) {
    throw new Error(`Invalid end_iso format: "${endStr}"`);
  }

  return {
    start: { dateTime: cleanStart, timeZone: TIMEZONE },
    end: { dateTime: endStr, timeZone: TIMEZONE },
  };
}

export function formatEventSummary(ev) {
  const allDay = Boolean(ev?.start?.date && !ev?.start?.dateTime);
  const startRaw = ev?.start?.dateTime || ev?.start?.date || "";
  const endRaw = ev?.end?.dateTime || ev?.end?.date || "";

  return {
    id: ev?.id || "",
    summary: ev?.summary || "(ללא כותרת)",
    allDay,
    start: startRaw,
    end: endRaw,
    startLocal: formatDateLocal(startRaw, allDay),
    endLocal: formatDateLocal(endRaw, allDay),
    location: ev?.location || "",
    description: ev?.description ? String(ev.description).slice(0, 500) : "",
    htmlLink: ev?.htmlLink || "",
    attendees: Array.isArray(ev?.attendees)
      ? ev.attendees.map((a) => a.displayName || a.email).filter(Boolean)
      : [],
  };
}

export async function listCalendars() {
  const data = await googleApiRequest(
    `${CALENDAR_BASE}/users/me/calendarList?minAccessRole=reader`
  );
  const items = Array.isArray(data.items) ? data.items : [];
  return {
    count: items.length,
    calendars: items.map((c) => ({
      id: c.id,
      summary: c.summaryOverride || c.summary || c.id,
      primary: Boolean(c.primary),
      accessRole: c.accessRole || "",
      timeZone: c.timeZone || "",
    })),
  };
}

export async function listCalendarEvents({
  calendarId = DEFAULT_CALENDAR_ID,
  timeMinIso = "",
  timeMaxIso = "",
  days = 7,
  query = "",
  maxResults = 30,
} = {}) {
  const calId = (calendarId || DEFAULT_CALENDAR_ID).trim();
  const now = new Date();
  const safeDays = Math.min(90, Math.max(1, Number(days) || 7));

  let timeMin = String(timeMinIso || "").trim();
  if (!timeMin) {
    // Default: start slightly before now so ongoing events today are included
    timeMin = new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString();
  }

  let timeMax = String(timeMaxIso || "").trim();
  if (!timeMax) {
    const baseTs = Date.parse(timeMin);
    const startTs = Number.isNaN(baseTs) ? now.getTime() : baseTs;
    timeMax = new Date(startTs + safeDays * 24 * 60 * 60 * 1000).toISOString();
  }

  const params = new URLSearchParams({
    singleEvents: "true",
    orderBy: "startTime",
    timeZone: TIMEZONE,
    timeMin,
    timeMax,
    maxResults: String(Math.min(100, Math.max(1, Number(maxResults) || 30))),
  });

  const cleanQuery = String(query || "").trim();
  if (cleanQuery) {
    params.set("q", cleanQuery);
  }

  const url = `${CALENDAR_BASE}/calendars/${encodeURIComponent(
    calId
  )}/events?${params.toString()}`;
  const data = await googleApiRequest(url);
  const items = Array.isArray(data.items) ? data.items : [];

  return {
    calendarId: calId,
    calendarSummary: data.summary || calId,
    timeMin,
    timeMax,
    count: items.length,
    events: items.map(formatEventSummary),
  };
}

export async function createCalendarEvent({
  calendarId = DEFAULT_CALENDAR_ID,
  summary,
  startIso,
  endIso = "",
  allDay = false,
  location = "",
  description = "",
  attendees = [],
} = {}) {
  const cleanSummary = String(summary || "").trim();
  if (!cleanSummary) {
    throw new Error("Event summary (title) cannot be empty.");
  }

  const calId = (calendarId || DEFAULT_CALENDAR_ID).trim();
  const timePayload = buildEventTimePayload({ startIso, endIso, allDay });

  const body = {
    summary: cleanSummary,
    ...timePayload,
    ...(location ? { location: String(location).trim() } : {}),
    ...(description ? { description: String(description).trim() } : {}),
  };

  const validAttendees = (Array.isArray(attendees) ? attendees : [])
    .map((e) => String(e || "").trim())
    .filter((e) => e.includes("@"))
    .map((email) => ({ email }));
  if (validAttendees.length > 0) {
    body.attendees = validAttendees;
  }

  const url = `${CALENDAR_BASE}/calendars/${encodeURIComponent(calId)}/events`;
  const created = await googleApiRequest(url, {
    method: "POST",
    body: JSON.stringify(body),
  });

  return {
    calendarId: calId,
    event: formatEventSummary(created),
  };
}

export async function updateCalendarEvent({
  calendarId = DEFAULT_CALENDAR_ID,
  eventId,
  summary,
  startIso,
  endIso,
  allDay,
  location,
  description,
} = {}) {
  const cleanEventId = String(eventId || "").trim();
  if (!cleanEventId) {
    throw new Error("event_id is required.");
  }

  const calId = (calendarId || DEFAULT_CALENDAR_ID).trim();
  const patch = {};

  if (summary !== undefined) patch.summary = String(summary).trim();
  if (location !== undefined) patch.location = String(location).trim();
  if (description !== undefined) patch.description = String(description).trim();
  if (startIso !== undefined) {
    Object.assign(
      patch,
      buildEventTimePayload({
        startIso,
        endIso: endIso || "",
        allDay: Boolean(allDay),
      })
    );
  }

  if (Object.keys(patch).length === 0) {
    throw new Error("No fields provided to update.");
  }

  const url = `${CALENDAR_BASE}/calendars/${encodeURIComponent(
    calId
  )}/events/${encodeURIComponent(cleanEventId)}`;
  const updated = await googleApiRequest(url, {
    method: "PATCH",
    body: JSON.stringify(patch),
  });

  return {
    calendarId: calId,
    event: formatEventSummary(updated),
  };
}

export async function deleteCalendarEvent({
  calendarId = DEFAULT_CALENDAR_ID,
  eventId,
} = {}) {
  const cleanEventId = String(eventId || "").trim();
  if (!cleanEventId) {
    throw new Error("event_id is required.");
  }
  const calId = (calendarId || DEFAULT_CALENDAR_ID).trim();
  const url = `${CALENDAR_BASE}/calendars/${encodeURIComponent(
    calId
  )}/events/${encodeURIComponent(cleanEventId)}`;
  await googleApiRequest(url, { method: "DELETE" });
  return {
    calendarId: calId,
    deletedEventId: cleanEventId,
  };
}

export function formatEventsListMarkdown(events, heading) {
  if (!Array.isArray(events) || events.length === 0) {
    return `${heading}\n\n✅ אין אירועים מתוזמנים בטווח הזה.`;
  }

  const lines = [heading, ""];
  for (const ev of events) {
    const when = ev.allDay
      ? `${ev.startLocal} (כל היום)`
      : ev.startLocal;
    const loc = ev.location ? ` · 📍 ${ev.location}` : "";
    lines.push(`• **${ev.summary}** — \`${when}\`${loc}`);
  }
  return lines.join("\n");
}
