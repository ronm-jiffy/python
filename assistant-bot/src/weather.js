import fs from "node:fs";
import path from "node:path";
import { writeJsonAtomic } from "./storage.js";

const DATA_DIR = path.resolve("data");
const GEOCODE_CACHE_FILE = path.join(DATA_DIR, "geocode-cache.json");
const GEOCODE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const FORECAST_TTL_MS = 15 * 60 * 1000; // 15 minutes
const API_TIMEOUT_MS = 10000;

export const DEFAULT_LOCATION =
  (process.env.DEFAULT_LOCATION || "").trim() || "פרדס חנה-כרכור";

// In-memory forecast cache keyed by rounded coordinates + days
const forecastCache = new Map();

// Fast built-in lookup for common Israeli locations (Hebrew & English variants)
const BUILTIN_PLACES = [
  {
    aliases: ["פרדס חנה", "פרדס חנה כרכור", "כרכור", "pardes hanna", "pardes hanna karkur", "karkur"],
    place: { name: "פרדס חנה-כרכור", country: "ישראל", lat: 32.4741, lon: 34.9706, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["תל אביב", "תל אביב יפו", "תא", "tel aviv", "tel aviv yafo"],
    place: { name: "תל אביב-יפו", country: "ישראל", lat: 32.0853, lon: 34.7818, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["ירושלים", "jerusalem"],
    place: { name: "ירושלים", country: "ישראל", lat: 31.7683, lon: 35.2137, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["חיפה", "haifa"],
    place: { name: "חיפה", country: "ישראל", lat: 32.794, lon: 34.9896, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["באר שבע", "באר-שבע", "beer sheva", "beersheba"],
    place: { name: "באר שבע", country: "ישראל", lat: 31.2518, lon: 34.7913, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["אילת", "eilat"],
    place: { name: "אילת", country: "ישראל", lat: 29.5577, lon: 34.9519, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["חדרה", "hadera"],
    place: { name: "חדרה", country: "ישראל", lat: 32.434, lon: 34.9197, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["בנימינה", "בנימינה גבעת עדה", "גבעת עדה", "binyamina"],
    place: { name: "בנימינה-גבעת עדה", country: "ישראל", lat: 32.5236, lon: 34.9467, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["זכרון יעקב", "זיכרון יעקב", "zikhron yaakov", "zichron yaakov"],
    place: { name: "זכרון יעקב", country: "ישראל", lat: 32.5708, lon: 34.9514, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["קיסריה", "caesarea"],
    place: { name: "קיסריה", country: "ישראל", lat: 32.5186, lon: 34.9045, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["נתניה", "netanya"],
    place: { name: "נתניה", country: "ישראל", lat: 32.3215, lon: 34.8532, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["הרצליה", "herzliya"],
    place: { name: "הרצליה", country: "ישראל", lat: 32.1624, lon: 34.8447, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["רעננה", "raanana"],
    place: { name: "רעננה", country: "ישראל", lat: 32.1848, lon: 34.8713, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["כפר סבא", "kfar saba"],
    place: { name: "כפר סבא", country: "ישראל", lat: 32.1782, lon: 34.9076, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["רמת גן", "ramat gan"],
    place: { name: "רמת גן", country: "ישראל", lat: 32.0684, lon: 34.8248, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["פתח תקווה", "פתח תקוה", "petah tikva"],
    place: { name: "פתח תקווה", country: "ישראל", lat: 32.084, lon: 34.8878, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["ראשון לציון", "ראשלצ", "rishon lezion"],
    place: { name: "ראשון לציון", country: "ישראל", lat: 31.973, lon: 34.7925, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["רחובות", "rehovot"],
    place: { name: "רחובות", country: "ישראל", lat: 31.8928, lon: 34.8113, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["מודיעין", "מודיעין מכבים רעות", "modiin"],
    place: { name: "מודיעין-מכבים-רעות", country: "ישראל", lat: 31.8969, lon: 35.0104, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["אשדוד", "ashdod"],
    place: { name: "אשדוד", country: "ישראל", lat: 31.8044, lon: 34.6553, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["אשקלון", "ashkelon"],
    place: { name: "אשקלון", country: "ישראל", lat: 31.6688, lon: 34.5743, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["טבריה", "tiberias"],
    place: { name: "טבריה", country: "ישראל", lat: 32.7922, lon: 35.5312, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["צפת", "safed", "tzfat"],
    place: { name: "צפת", country: "ישראל", lat: 32.9646, lon: 35.496, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["עכו", "acre", "akko"],
    place: { name: "עכו", country: "ישראל", lat: 32.9278, lon: 35.0818, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["מצפה רמון", "mitzpe ramon"],
    place: { name: "מצפה רמון", country: "ישראל", lat: 30.6102, lon: 34.8019, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["חרמון", "הר חרמון", "mount hermon", "hermon"],
    place: { name: "הר חרמון", country: "ישראל", lat: 33.3075, lon: 35.7867, timezone: "Asia/Jerusalem" },
  },
  {
    aliases: ["ים המלח", "עין בוקק", "dead sea", "ein bokek"],
    place: { name: "ים המלח (עין בוקק)", country: "ישראל", lat: 31.198, lon: 35.3627, timezone: "Asia/Jerusalem" },
  },
];

const BUILTIN_INDEX = new Map();
for (const entry of BUILTIN_PLACES) {
  for (const alias of entry.aliases) {
    BUILTIN_INDEX.set(normalizeLocationKey(alias), entry.place);
  }
}

export function normalizeLocationKey(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/["'״׳`]/g, "")
    .replace(/[-–—_,]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function describeWmoCode(code) {
  const c = Number(code);
  const map = {
    0: "☀️ בהיר",
    1: "🌤️ בעיקר בהיר",
    2: "⛅ מעונן חלקית",
    3: "☁️ מעונן",
    45: "🌫️ ערפל",
    48: "🌫️ ערפל קפוא",
    51: "🌦️ טפטוף קל",
    53: "🌦️ טפטוף בינוני",
    55: "🌧️ טפטוף צפוף",
    56: "🌧️ טפטוף קופא קל",
    57: "🌧️ טפטוף קופא חזק",
    61: "🌧️ גשם קל",
    63: "🌧️ גשם בינוני",
    65: "🌧️ גשם חזק",
    66: "🌧️ גשם קופא קל",
    67: "🌧️ גשם קופא חזק",
    71: "❄️ שלג קל",
    73: "❄️ שלג בינוני",
    75: "❄️ שלג כבד",
    77: "❄️ גרגירי שלג",
    80: "🌦️ ממטרים קלים",
    81: "🌧️ ממטרים בינוניים",
    82: "⛈️ ממטרים עזים",
    85: "🌨️ ממטרי שלג קלים",
    86: "🌨️ ממטרי שלג כבדים",
    95: "⛈️ סופת רעמים",
    96: "⛈️ סופת רעמים עם ברד קל",
    99: "⛈️ סופת רעמים עם ברד כבד",
  };
  return map[c] || `קוד מזג אוויר ${c}`;
}

function loadGeocodeCache() {
  if (!fs.existsSync(GEOCODE_CACHE_FILE)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(GEOCODE_CACHE_FILE, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveGeocodeCacheEntry(keys, place) {
  try {
    const cache = loadGeocodeCache();
    const record = {
      ...place,
      cachedAt: Date.now(),
    };
    for (const k of keys) {
      if (k) cache[k] = record;
    }
    writeJsonAtomic(GEOCODE_CACHE_FILE, cache);
  } catch (err) {
    console.warn("Failed to save geocode cache:", err.message);
  }
}

async function queryOpenMeteoGeocoding(query, language = "he") {
  const url = `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(
    query
  )}&count=5&language=${encodeURIComponent(language)}&format=json`;
  const res = await fetch(url, { signal: AbortSignal.timeout(API_TIMEOUT_MS) });
  if (!res.ok) return null;
  const data = await res.json();
  const list = Array.isArray(data?.results) ? data.results : [];
  if (list.length === 0) return null;

  // Prefer Israel when query contains Hebrew characters and an IL match exists
  const hasHebrew = /[\u0590-\u05FF]/.test(query);
  const picked =
    (hasHebrew && list.find((r) => r.country_code === "IL")) || list[0];

  return {
    name: picked.name || query,
    admin1: picked.admin1 || "",
    country: picked.country || picked.country_code || "",
    lat: Number(picked.latitude),
    lon: Number(picked.longitude),
    timezone: picked.timezone || "auto",
  };
}

async function queryNominatimGeocoding(query) {
  const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&accept-language=he&q=${encodeURIComponent(
    query
  )}`;
  const res = await fetch(url, {
    headers: {
      "User-Agent": "assistant-bot/1.0 (personal family telegram assistant)",
    },
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const list = await res.json();
  if (!Array.isArray(list) || list.length === 0) return null;
  const top = list[0];
  return {
    name: String(top.display_name || query).split(",")[0].trim(),
    admin1: "",
    country: "",
    lat: Number(top.lat),
    lon: Number(top.lon),
    timezone: "auto",
  };
}

/**
 * Resolves a Hebrew or English location name into coordinates via:
 * 1. Built-in Israeli cities dictionary
 * 2. Persistent geocode cache (data/geocode-cache.json)
 * 3. Open-Meteo Geocoding API (Hebrew + optional English name)
 * 4. Nominatim fallback
 */
export async function resolveLocation(location, locationEn = "") {
  const rawPrimary = String(location || "").trim() || DEFAULT_LOCATION;
  const rawEn = String(locationEn || "").trim();
  const keyPrimary = normalizeLocationKey(rawPrimary);
  const keyEn = normalizeLocationKey(rawEn);

  if (BUILTIN_INDEX.has(keyPrimary)) {
    return { ...BUILTIN_INDEX.get(keyPrimary), source: "builtin" };
  }
  if (keyEn && BUILTIN_INDEX.has(keyEn)) {
    return { ...BUILTIN_INDEX.get(keyEn), source: "builtin" };
  }

  const cache = loadGeocodeCache();
  const now = Date.now();
  for (const key of [keyPrimary, keyEn].filter(Boolean)) {
    const hit = cache[key];
    if (hit && now - Number(hit.cachedAt || 0) < GEOCODE_TTL_MS) {
      return {
        name: hit.name,
        admin1: hit.admin1 || "",
        country: hit.country || "",
        lat: Number(hit.lat),
        lon: Number(hit.lon),
        timezone: hit.timezone || "auto",
        source: "cache",
      };
    }
  }

  // Try Open-Meteo Geocoding API
  let resolved = await queryOpenMeteoGeocoding(rawPrimary, "he");
  if (!resolved && rawEn) {
    resolved = await queryOpenMeteoGeocoding(rawEn, "en");
  }
  if (!resolved) {
    resolved = await queryOpenMeteoGeocoding(rawPrimary, "en");
  }
  if (!resolved) {
    resolved = await queryNominatimGeocoding(rawPrimary);
  }
  if (!resolved && rawEn) {
    resolved = await queryNominatimGeocoding(rawEn);
  }

  if (!resolved || !Number.isFinite(resolved.lat) || !Number.isFinite(resolved.lon)) {
    throw new Error(`לא הצלחתי למצוא קואורדינטות עבור "${rawPrimary}".`);
  }

  saveGeocodeCacheEntry([keyPrimary, keyEn], resolved);
  return { ...resolved, source: "geocoding" };
}

function getDayOfWeekHe(dateStr) {
  // Parse YYYY-MM-DD safely at noon UTC to avoid timezone day-shift
  const d = new Date(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("he-IL", {
    weekday: "long",
    timeZone: "UTC",
  }).format(d);
}

/**
 * Fetches structured weather forecast from Open-Meteo with a 15-minute cache.
 */
export async function getWeatherForecast({
  location = "",
  locationEn = "",
  days = 5,
  includeHourly = true,
  hourlyHours = 48,
} = {}) {
  const place = await resolveLocation(location, locationEn);
  const safeDays = Math.min(14, Math.max(1, Math.round(Number(days) || 5)));
  const cacheKey = `${place.lat.toFixed(3)},${place.lon.toFixed(3)},${safeDays}`;

  let raw = null;
  const cached = forecastCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < FORECAST_TTL_MS) {
    raw = cached.data;
  } else {
    const params = new URLSearchParams({
      latitude: String(place.lat),
      longitude: String(place.lon),
      timezone: "auto",
      forecast_days: String(safeDays),
      current:
        "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,rain,weather_code,wind_speed_10m,wind_gusts_10m",
      daily:
        "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,rain_sum,precipitation_probability_max,wind_speed_10m_max,wind_gusts_10m_max,sunrise,sunset",
      hourly:
        "temperature_2m,precipitation_probability,precipitation,rain,weather_code,wind_speed_10m",
    });

    const url = `https://api.open-meteo.com/v1/forecast?${params.toString()}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(API_TIMEOUT_MS) });
    if (!res.ok) {
      throw new Error(`Open-Meteo API error (HTTP ${res.status})`);
    }
    raw = await res.json();
    forecastCache.set(cacheKey, { fetchedAt: Date.now(), data: raw });
  }

  const c = raw.current || {};
  const current = {
    time: c.time || "",
    tempC: c.temperature_2m ?? null,
    feelsLikeC: c.apparent_temperature ?? null,
    humidityPct: c.relative_humidity_2m ?? null,
    precipitationMm: c.precipitation ?? 0,
    rainMm: c.rain ?? 0,
    windKmh: c.wind_speed_10m ?? null,
    gustsKmh: c.wind_gusts_10m ?? null,
    weatherCode: c.weather_code ?? null,
    conditionHe: describeWmoCode(c.weather_code),
  };

  const d = raw.daily || {};
  const dates = Array.isArray(d.time) ? d.time : [];
  const daily = dates.map((date, idx) => ({
    date,
    dayOfWeekHe: getDayOfWeekHe(date),
    tempMinC: d.temperature_2m_min?.[idx] ?? null,
    tempMaxC: d.temperature_2m_max?.[idx] ?? null,
    precipitationMm: d.precipitation_sum?.[idx] ?? 0,
    rainMm: d.rain_sum?.[idx] ?? 0,
    rainProbabilityMaxPct: d.precipitation_probability_max?.[idx] ?? null,
    windMaxKmh: d.wind_speed_10m_max?.[idx] ?? null,
    gustsMaxKmh: d.wind_gusts_10m_max?.[idx] ?? null,
    weatherCode: d.weather_code?.[idx] ?? null,
    conditionHe: describeWmoCode(d.weather_code?.[idx]),
    sunrise: d.sunrise?.[idx] ? String(d.sunrise[idx]).slice(11, 16) : "",
    sunset: d.sunset?.[idx] ? String(d.sunset[idx]).slice(11, 16) : "",
  }));

  let hourly = undefined;
  if (includeHourly && raw.hourly && Array.isArray(raw.hourly.time)) {
    const h = raw.hourly;
    const maxHours = Math.min(96, Math.max(6, Math.round(Number(hourlyHours) || 48)));
    // Start from the current local hour reported by Open-Meteo so past hours today are skipped
    const currentHourPrefix = current.time ? current.time.slice(0, 13) : "";
    let startIdx = currentHourPrefix
      ? h.time.findIndex((t) => String(t).slice(0, 13) >= currentHourPrefix)
      : 0;
    if (startIdx < 0) startIdx = 0;

    hourly = [];
    for (let i = startIdx; i < Math.min(h.time.length, startIdx + maxHours); i++) {
      hourly.push({
        time: h.time[i],
        tempC: h.temperature_2m?.[i] ?? null,
        rainProbPct: h.precipitation_probability?.[i] ?? null,
        precipMm: h.precipitation?.[i] ?? 0,
        windKmh: h.wind_speed_10m?.[i] ?? null,
        conditionHe: describeWmoCode(h.weather_code?.[i]),
      });
    }
  }

  return {
    ok: true,
    provider: "open-meteo",
    location: {
      name: place.name,
      country: place.country || "",
      lat: place.lat,
      lon: place.lon,
      timezone: raw.timezone || place.timezone,
    },
    current,
    daily,
    ...(hourly ? { hourly } : {}),
  };
}
