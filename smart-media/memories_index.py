"""Family Memories Video Indexer & Catalog.

Read-only scanner for personal/family video folders (e.g. `/mnt/external-media/Memories`)
that never moves, renames, or modifies source files. Instead, it builds and maintains
a structured JSON index (`data/memories_index.json`) with:
- Smart year & date estimation (filename patterns, Hebrew dates, ffprobe creation_time,
  digitization-batch detection, mtime fallback) with confidence & source tracking.
- Location estimation (ISO6709 GPS tags if present + bilingual Hebrew/English gazetteer).
- Event category, collection/album grouping, people/keyword tags, and raw/unprocessed
  duplicate detection (`לפני עיבוד`, `stam_footage`, `MISTAKE`, `Untitled`).
- Technical codec/resolution/duration probing (with sanity guard for broken AVI headers)
  and Samsung QE65Q80T playback compatibility mode.
- Preserved manual user overrides across rescans.
- Fast 16:9 JPEG poster thumbnail generation (`data/memories_thumbs/<id>.jpg`).
"""

from __future__ import annotations

import datetime
import hashlib
import json
import os
import re
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from app_logger import get_logger
from media_probe import MediaInfo, decide_playback, parse_ffprobe_output

mem_logger = get_logger("memories_index")

DEFAULT_MEMORIES_DIR = Path("/mnt/external-media/Memories")
DEFAULT_INDEX_PATH = Path(__file__).resolve().parent / "data" / "memories_index.json"
DEFAULT_THUMBS_DIR = Path(__file__).resolve().parent / "data" / "memories_thumbs"

MEMORY_VIDEO_EXTENSIONS = {
    ".mkv",
    ".mp4",
    ".m4v",
    ".mov",
    ".avi",
    ".wmv",
    ".mpg",
    ".mpeg",
    ".ts",
    ".webm",
    ".mts",
    ".m2ts",
    ".3gp",
}

# Sanity cap: any single file reporting > 12 hours is treated as a broken container header
_MAX_REASONABLE_DURATION_SEC = 12 * 3600.0

# --- Date / Year Regexes ---
_RE_YYYY_MM_DD = re.compile(r"(?<!\d)((?:19|20)\d{2})[-_.](\d{2})[-_.](\d{2})(?!\d)")
_RE_YYYY_MMDD = re.compile(r"(?<!\d)((?:19|20)\d{2})[_-](\d{2})(\d{2})(?:[_-]\d{6})?(?!\d)")
_RE_YYYYMMDD = re.compile(r"(?<!\d)((?:19|20)\d{2})(\d{2})(\d{2})(?:[_-]\d{6})?(?!\d)")
_RE_DD_MM_YYYY = re.compile(r"(?<!\d)(\d{1,2})[-_.](\d{1,2})[-_.]((?:19|20)\d{2})(?!\d)")
_RE_DD_MM_YY = re.compile(r"(?<!\d)(\d{2})[-_.](\d{2})[-_.](\d{2})(?!\d)")
_RE_YEAR_4 = re.compile(r"(?<!\d)((?:19[5-9]\d|20[0-3]\d))(?!\d)")

_HEBREW_MONTHS: Dict[str, int] = {
    "ינואר": 1,
    "פברואר": 2,
    "מרץ": 3,
    "מרס": 3,
    "אפריל": 4,
    "מאי": 5,
    "יוני": 6,
    "יולי": 7,
    "אוגוסט": 8,
    "ספטמבר": 9,
    "אוקטובר": 10,
    "נובמבר": 11,
    "דצמבר": 12,
}
_RE_HEB_MONTH_YEAR = re.compile(
    r"(?:(\d{1,2})(?:\s*[-–]\s*\d{1,2})?\s+)?("
    + "|".join(_HEBREW_MONTHS.keys())
    + r")\s+((?:19|20)\d{2})"
)

# --- Bilingual Location Gazetteer ---
# Ordered from more specific to more general so sub-locations match first.
_LOCATION_PATTERNS: List[Tuple[str, str, str]] = [
    # (regex pattern, display_location_he, country_he)
    (r"אילת|eilat", "אילת, ישראל", "ישראל"),
    (r"תל[\s_-]?אביב|tel[\s_-]?aviv", "תל אביב, ישראל", "ישראל"),
    (r"ירושלים|jerusalem", "ירושלים, ישראל", "ישראל"),
    (r"חיפה|haifa", "חיפה, ישראל", "ישראל"),
    (r"כינרת|כנרת|kinneret|galilee", "כנרת, ישראל", "ישראל"),
    (r"ים\s*המלח|dead\s*sea", "ים המלח, ישראל", "ישראל"),
    (r"חרמון|hermon", "חרמון, ישראל", "ישראל"),
    (r"רמת\s*הגולן|גולן|golan", "רמת הגולן, ישראל", "ישראל"),
    (r"נגב|מצפה\s*רמון|negev", "הנגב, ישראל", "ישראל"),
    (r"בואנוס\s*איירס|buenos\s*aires", "בואנוס איירס, ארגנטינה", "ארגנטינה"),
    (r"פטגוניה|patagonia", "פטגוניה, דרום אמריקה", "דרום אמריקה"),
    (r"בוליביה|bolivia", "בוליביה", "בוליביה"),
    (r"ברזיל|brazil", "ברזיל", "ברזיל"),
    (r"פרו(?!מו)|peru", "פרו", "פרו"),
    (r"דרום\s*אמריקה|south\s*america", "דרום אמריקה", "דרום אמריקה"),
    (r"מצריי?ם|egypt|סיני|sinai", "מצרים", "מצרים"),
    (r"קניה|kenya", "קניה", "קניה"),
    (r"מרוקו|morocco", "מרוקו", "מרוקו"),
    (r"ארצות\s*הברית|ארה\"?ב|usa|united\s*states|new\s*york|ניו\s*יורק", "ארצות הברית", "ארצות הברית"),
    (r"איטליה|italy|רומא|rome|ונציה|venice", "איטליה", "איטליה"),
    (r"יוון|greece|כרתים|רודוס|אתונה", "יוון", "יוון"),
    (r"צרפת|france|פריז|paris", "צרפת", "צרפת"),
    (r"ספרד|spain|ברצלונה|מדריד", "ספרד", "ספרד"),
    (r"אנגליה|בריטניה|לונדון|london|uk\b", "בריטניה", "בריטניה"),
    (r"תאילנד|thailand", "תאילנד", "תאילנד"),
    (r"יפן|japan|טוקיו|tokyo", "יפן", "יפן"),
    (r"גרמניה|germany|ברלין|berlin", "גרמניה", "גרמניה"),
    (r"שוויץ|switzerland", "שוויץ", "שוויץ"),
    (r"אוסטריה|austria|וינה", "אוסטריה", "אוסטריה"),
    (r"הולנד|netherlands|אמסטרדם|amsterdam", "הולנד", "הולנד"),
    (r"קפריסין|cyprus", "קפריסין", "קפריסין"),
    (r"טורקיה|turkey", "טורקיה", "טורקיה"),
]

# --- Event / Category Rules ---
_CATEGORY_RULES: List[Tuple[str, str]] = [
    (r"חתונ|wedding|ceremony|reception|חופה", "חתונות"),
    (r"בר\s*מצוו?ה|בת\s*מצוו?ה|mitzvah", "בר/בת מצווה"),
    (r"יום\s*הולדת|יום\s*נישואין|בת\s*\d{2}|בן\s*\d{2}|שנה_קליפ|סמירה\s*72|birthday|anniversary", "ימי הולדת ואירועים"),
    (r"צליל|טיול|dive|diving|trip|vacation|beach|satil", "טיולים וצלילה"),
]

# --- Raw / Unprocessed Folder & Filename Indicators ---
_RE_RAW_PATH = re.compile(
    r"(לפני\s*עיבוד|stam_footage|raw_footage|\bmistake\b|^untitled$)",
    re.IGNORECASE,
)

# --- Known / Common Family Tag Tokens (extracted dynamically + clean patterns) ---
_STOP_WORDS = {
    "סרטון",
    "קליפ",
    "חלק",
    "דיסק",
    "חתונה",
    "בר",
    "בת",
    "מצווה",
    "יום",
    "הולדת",
    "טיול",
    "צלילה",
    "לפני",
    "עיבוד",
    "לבני",
    "בני",
    "video",
    "promo",
    "ceremony",
    "dance",
    "dance1",
    "dance2",
    "ending",
    "reception",
    "wishes",
    "untitled",
    "mistake",
    "stam",
    "footage",
    "good",
    "deep",
    "blue",
    "shallow",
    "fishies",
    "plants",
    "fish",
    "big",
    "gear",
    "slowly",
}


def make_memory_id(rel_path: str) -> str:
    """Stable short deterministic ID derived from the file's relative path."""
    return hashlib.sha1(rel_path.encode("utf-8")).hexdigest()[:12]


def _valid_date(y: int, m: int, d: int) -> Optional[str]:
    if not (1950 <= y <= 2035 and 1 <= m <= 12 and 1 <= d <= 31):
        return None
    try:
        dt = datetime.date(y, m, d)
        return dt.isoformat()
    except ValueError:
        return None


def extract_date_from_text(text: str) -> Tuple[Optional[int], str, str]:
    """Extract (year, iso_date_or_empty, matched_rule) from a filename or folder path."""
    # 1. Hebrew month + year (e.g., "02-09 דצמבר 2010")
    m = _RE_HEB_MONTH_YEAR.search(text)
    if m:
        day = int(m.group(1)) if m.group(1) else 1
        month = _HEBREW_MONTHS[m.group(2)]
        year = int(m.group(3))
        iso = _valid_date(year, month, day) or f"{year:04d}-{month:02d}"
        return year, iso, "filename_hebrew_date"

    # 2. YYYY-MM-DD / YYYY_MM_DD
    m = _RE_YYYY_MM_DD.search(text)
    if m:
        iso = _valid_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if iso:
            return int(m.group(1)), iso, "filename_date"

    # 3. YYYY_MMDD (e.g. 2016_0414_154541_001)
    m = _RE_YYYY_MMDD.search(text)
    if m:
        iso = _valid_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if iso:
            return int(m.group(1)), iso, "filename_date"

    # 4. YYYYMMDD
    m = _RE_YYYYMMDD.search(text)
    if m:
        iso = _valid_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if iso:
            return int(m.group(1)), iso, "filename_date"

    # 5. DD_MM_YYYY
    m = _RE_DD_MM_YYYY.search(text)
    if m:
        iso = _valid_date(int(m.group(3)), int(m.group(2)), int(m.group(1)))
        if iso:
            return int(m.group(3)), iso, "filename_date"

    # 6. DD_MM_YY (e.g. 28_08_14 -> 2014-08-28)
    m = _RE_DD_MM_YY.search(text)
    if m:
        d, mo, yy = int(m.group(1)), int(m.group(2)), int(m.group(3))
        year = (2000 + yy) if yy <= 35 else (1900 + yy)
        iso = _valid_date(year, mo, d)
        if iso:
            return year, iso, "filename_date_short"

    # 7. Plain 4-digit year (e.g. "2013", "מצריים 2010")
    m = _RE_YEAR_4.search(text)
    if m:
        year = int(m.group(1))
        return year, str(year), "filename_year"

    return None, "", ""


def _parse_iso_creation_time(raw: str) -> Tuple[Optional[int], str]:
    if not raw:
        return None, ""
    m = re.match(r"((?:19|20)\d{2})-(\d{2})-(\d{2})", raw.strip())
    if m:
        iso = _valid_date(int(m.group(1)), int(m.group(2)), int(m.group(3)))
        if iso:
            return int(m.group(1)), iso
    m4 = _RE_YEAR_4.search(raw)
    if m4:
        return int(m4.group(1)), m4.group(1)
    return None, ""


def _parse_iso6709_location(raw: str) -> str:
    """Parse QuickTime/MP4 ISO 6709 GPS string like '+32.0853+034.7818/' into readable coords."""
    if not raw:
        return ""
    m = re.match(r"([+-]\d+(?:\.\d+)?)([+-]\d+(?:\.\d+)?)", raw.strip())
    if not m:
        return ""
    try:
        lat = float(m.group(1))
        lon = float(m.group(2))
        if abs(lat) < 0.001 and abs(lon) < 0.001:
            return ""
        # Quick bounding-box check for Eilat & Israel for nicer labels
        if 29.45 <= lat <= 29.65 and 34.85 <= lon <= 35.05:
            return "אילת, ישראל"
        if 29.5 <= lat <= 33.4 and 34.2 <= lon <= 35.9:
            return f"ישראל ({lat:.3f}, {lon:.3f})"
        return f"GPS ({lat:.3f}, {lon:.3f})"
    except ValueError:
        return ""


def estimate_location(rel_path: str, format_tags: Optional[Dict[str, Any]] = None) -> Tuple[str, str, str]:
    """Return (location_label, country, location_source)."""
    # 1. Check embedded GPS tags first (smartphones / GoPro)
    if format_tags:
        for key in ("location", "location-eng", "com.apple.quicktime.location.ISO6709"):
            val = format_tags.get(key)
            if val:
                gps_label = _parse_iso6709_location(str(val))
                if gps_label:
                    country = "ישראל" if "ישראל" in gps_label else ""
                    return gps_label, country, "gps_metadata"

    # 2. Match against bilingual Hebrew/English gazetteer in folder + filename
    for pattern, label, country in _LOCATION_PATTERNS:
        if re.search(pattern, rel_path, re.IGNORECASE):
            return label, country, "path_inference"

    return "", "", ""


def estimate_category(rel_path: str, location: str = "") -> str:
    """Classify a memory video into a clean Hebrew category."""
    for pattern, cat in _CATEGORY_RULES:
        if re.search(pattern, rel_path, re.IGNORECASE):
            return cat
    if location and not location.endswith("ישראל"):
        return "טיולים וצלילה"
    return "משפחה"


def detect_is_raw(rel_path: str, stem: str) -> bool:
    """Detect raw/unprocessed duplicate folders or outtake clips."""
    return bool(_RE_RAW_PATH.search(rel_path) or _RE_RAW_PATH.search(stem))


def derive_collection(rel_parts: Tuple[str, ...]) -> str:
    """Derive a clean human-friendly album/collection name from relative path parts."""
    folders = list(rel_parts[:-1])
    if not folders:
        return "סרטונים בודדים"

    # Drop noise/wrapper folders like 'stam_footage', 'דיסק 1', 'דיסק 2'
    cleaned: List[str] = []
    for f in folders:
        fl = f.strip()
        if fl.lower() == "stam_footage":
            continue
        if re.match(r"^דיסק\s*\d+$", fl):
            continue
        cleaned.append(fl)

    if not cleaned:
        return folders[0]

    # For `לבני ורותי/<Event>` or `לבני ורותי לפני עיבוד/<Event>`, use `<Event>` as the collection
    if len(cleaned) >= 2 and cleaned[0].startswith("לבני ורותי"):
        return cleaned[1]

    return cleaned[-1]


def build_display_title(rel_parts: Tuple[str, ...], stem: str, collection: str) -> str:
    """Build a clean, readable title for the UI."""
    folders = list(rel_parts[:-1])
    # Clean underscores/extra spaces
    pretty = re.sub(r"[_]+", " ", stem).strip()
    pretty = re.sub(r"\s+", " ", pretty)

    # Action-cam numbered clips like "01-SATIL_0415_142751_001" -> "01 - SATIL"
    m_cam = re.match(r"^(\d{2})[-_\s]+([A-Za-z][A-Za-z0-9\s_-]*?)\s+\d{4}\s+\d{3,6}(?:[- ]\d+)?$", pretty)
    if m_cam:
        label = re.sub(r"[-_]+", " ", m_cam.group(2)).strip()
        return f"{m_cam.group(1)} · {label}"

    # Pure timestamp clips like "2016 0414 154541 001" -> "צילום 14/04 15:45"
    m_ts = re.match(r"^((?:19|20)\d{2})\s+(\d{2})(\d{2})\s+(\d{2})(\d{2})\d{2}(?:\s+\d+)?$", pretty)
    if m_ts:
        return f"{collection} · {m_ts.group(3)}/{m_ts.group(2)} {m_ts.group(4)}:{m_ts.group(5)}"

    # Generic disc/part names ("דיסק 1-1", "חלק 3", "A1 t00", "Ceremony") -> prepend collection
    generic_stem = re.sub(r"-1$", "", pretty).strip()
    disc_folder = next((f for f in folders if re.match(r"^דיסק\s*\d+$", f.strip())), "")

    if re.match(r"^(דיסק|חלק|a1\s*t\d+|video|promo|ceremony|dance\d*|ending|reception|wishes|untitled|mistake|stam\s*beach)", generic_stem, re.IGNORECASE):
        if disc_folder and disc_folder not in generic_stem:
            return f"{collection} — {disc_folder}, {generic_stem}"
        return f"{collection} — {generic_stem}"

    # Clean trailing `-1` from HandBrake/DVD re-encodes like "בר מצווה רון חלק1-1"
    if re.search(r"חלק\s*\d+-1$", pretty):
        pretty = re.sub(r"-1$", "", pretty)

    return pretty


def extract_tags(rel_path: str, collection: str, location: str, category: str) -> List[str]:
    """Extract lightweight searchable tags from folder & filename."""
    tags: List[str] = []
    seen: set[str] = set()

    def _add(t: str) -> None:
        t = t.strip()
        if not t or len(t) < 2:
            return
        tl = t.lower()
        if tl in _STOP_WORDS or tl in seen:
            return
        seen.add(tl)
        tags.append(t)

    if collection and collection != "סרטונים בודדים":
        _add(collection)
    if location:
        _add(location.split(",")[0].strip())
    if category:
        _add(category)

    # Extract Hebrew words/names from path
    for token in re.findall(r"[\u0590-\u05FF]{2,}", rel_path):
        if token.lower() not in _STOP_WORDS:
            _add(token)

    return tags[:10]


def probe_memory_file(file_path: Path, ffprobe_bin: str = "ffprobe", timeout: float = 10.0) -> Tuple[Optional[MediaInfo], Dict[str, Any]]:
    """Run ffprobe once and return (MediaInfo, raw_format_tags)."""
    cmd = [
        ffprobe_bin,
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(file_path),
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=timeout)
    data = json.loads(proc.stdout)
    info = parse_ffprobe_output(data, path=str(file_path))

    # Guard against broken AVI container durations (e.g. 160026s)
    if info.duration_sec > _MAX_REASONABLE_DURATION_SEC:
        stream_durs = []
        for s in data.get("streams", []):
            try:
                d = float(s.get("duration") or 0.0)
                if 0 < d <= _MAX_REASONABLE_DURATION_SEC:
                    stream_durs.append(d)
            except (TypeError, ValueError):
                pass
        info.duration_sec = max(stream_durs) if stream_durs else 0.0

    fmt_tags = dict((data.get("format") or {}).get("tags") or {})
    # Also merge video stream tags (some MOV/MP4 store creation_time on stream)
    for s in data.get("streams", []):
        stags = s.get("tags") or {}
        if "creation_time" in stags and "creation_time" not in fmt_tags:
            fmt_tags["creation_time"] = stags["creation_time"]
    return info, fmt_tags


def estimate_year_and_date(
    rel_path: str,
    format_tags: Dict[str, Any],
    mtime: float,
    video_codec: str = "",
) -> Dict[str, Any]:
    """Multi-signal year & date estimation with confidence & source."""
    # 1. Filename / folder path explicit date or year (highest confidence)
    fn_year, fn_date, fn_rule = extract_date_from_text(rel_path)
    if fn_year is not None:
        return {
            "year": fn_year,
            "date": fn_date,
            "year_source": fn_rule,
            "year_confidence": "high",
            "year_note": "",
        }

    # 2. Container / stream creation_time
    ctime_raw = str(format_tags.get("creation_time") or format_tags.get("date") or "")
    ct_year, ct_date = _parse_iso_creation_time(ctime_raw)
    mtime_dt = datetime.datetime.fromtimestamp(mtime)
    mtime_date = mtime_dt.strftime("%Y-%m-%d")

    is_digitized_dvd = (
        "לבני ורותי" in rel_path
        or "דיסק" in rel_path
        or video_codec.lower() == "mpeg2video"
    )

    if ct_year is not None:
        # If creation_time is earlier than mtime by > 30 days, it's almost certainly the real filming/export date
        try:
            ct_dt = datetime.date.fromisoformat(ct_date)
            delta_days = (mtime_dt.date() - ct_dt).days
        except ValueError:
            delta_days = 0

        if is_digitized_dvd and abs(delta_days) <= 7:
            return {
                "year": ct_year,
                "date": ct_date,
                "year_source": "digitized_date",
                "year_confidence": "low",
                "year_note": "תאריך המרה מ-DVD (ייתכן שצולם מוקדם יותר)",
            }

        return {
            "year": ct_year,
            "date": ct_date,
            "year_source": "metadata_creation_time",
            "year_confidence": "high" if delta_days > 30 else "medium",
            "year_note": "",
        }

    # 3. Fallback to file mtime
    return {
        "year": mtime_dt.year,
        "date": mtime_date,
        "year_source": "file_mtime",
        "year_confidence": "low",
        "year_note": "הערכה לפי תאריך הקובץ בדיסק",
    }


def generate_memory_thumbnail(
    file_path: Path,
    thumb_path: Path,
    duration_sec: float = 0.0,
    ffmpeg_bin: str = "ffmpeg",
) -> bool:
    """Extract a crisp 480px-wide JPEG poster frame using fast input-side seek."""
    if not file_path.is_file():
        return False
    thumb_path.parent.mkdir(parents=True, exist_ok=True)
    # Seek to ~10% of video (clamped to 2s..25s) to skip black intros
    if duration_sec > 10:
        seek_sec = min(25.0, max(2.0, duration_sec * 0.10))
    elif duration_sec > 2:
        seek_sec = duration_sec * 0.35
    else:
        seek_sec = 0.0

    tmp_path = thumb_path.with_suffix(".tmp.jpg")
    for ss in (seek_sec, 0.0):
        cmd = [
            ffmpeg_bin,
            "-y",
            "-v",
            "error",
            "-ss",
            f"{ss:.2f}",
            "-i",
            str(file_path),
            "-frames:v",
            "1",
            "-vf",
            "scale=480:-2",
            "-q:v",
            "4",
            str(tmp_path),
        ]
        try:
            subprocess.run(cmd, check=True, capture_output=True, timeout=15.0)
            if tmp_path.is_file() and tmp_path.stat().st_size > 200:
                tmp_path.replace(thumb_path)
                return True
        except Exception:
            if tmp_path.is_file():
                try:
                    tmp_path.unlink()
                except OSError:
                    pass
    return False


class MemoriesIndex:
    """Manages the read-only family memories JSON index & thumbnails."""

    def __init__(
        self,
        memories_dir: Optional[Path | str] = None,
        index_path: Optional[Path | str] = None,
        thumbs_dir: Optional[Path | str] = None,
        probe_fn: Callable[[Path], Tuple[Optional[MediaInfo], Dict[str, Any]]] = probe_memory_file,
    ) -> None:
        env_dir = os.getenv("SMART_MEDIA_MEMORIES_DIR", "").strip()
        self.memories_dir = Path(memories_dir) if memories_dir else (Path(env_dir) if env_dir else DEFAULT_MEMORIES_DIR)
        self.index_path = Path(index_path) if index_path else DEFAULT_INDEX_PATH
        self.thumbs_dir = Path(thumbs_dir) if thumbs_dir else DEFAULT_THUMBS_DIR
        self.probe_fn = probe_fn
        self._lock = threading.RLock()
        self._cache: Optional[Dict[str, Any]] = None

    def _load_raw(self) -> Dict[str, Any]:
        with self._lock:
            if self._cache is not None:
                return self._cache
            if self.index_path.is_file():
                try:
                    data = json.loads(self.index_path.read_text(encoding="utf-8"))
                    if isinstance(data, dict) and isinstance(data.get("items"), list):
                        self._cache = data
                        return data
                except Exception as exc:
                    mem_logger.warning("Failed reading memories index %s: %s", self.index_path, exc)
            empty = {
                "version": 1,
                "root_dir": str(self.memories_dir),
                "generated_at": 0.0,
                "total_count": 0,
                "user_overrides": {},
                "items": [],
            }
            self._cache = empty
            return empty

    def _save_raw(self, data: Dict[str, Any]) -> None:
        with self._lock:
            self.index_path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.index_path.with_suffix(".tmp.json")
            tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            tmp.replace(self.index_path)
            self._cache = data

    def scan_and_index(self, generate_thumbs: bool = True, force_reprobe: bool = False) -> Dict[str, Any]:
        """Scan memories_dir (read-only), build/update JSON index, preserve user overrides."""
        root = self.memories_dir
        if not root.is_dir():
            raise FileNotFoundError(f"Memories directory not found: {root}")

        existing = self._load_raw()
        overrides: Dict[str, Dict[str, Any]] = dict(existing.get("user_overrides") or {})
        prev_by_rel: Dict[str, Dict[str, Any]] = {
            str(it.get("rel_path", "")): it for it in existing.get("items", [])
        }

        discovered = sorted(
            p for p in root.rglob("*")
            if p.is_file() and p.suffix.lower() in MEMORY_VIDEO_EXTENSIONS and not p.name.startswith(".")
        )

        items: List[Dict[str, Any]] = []
        probed_count = 0
        reused_count = 0
        thumbs_generated = 0
        errors: List[str] = []

        for file_path in discovered:
            rel_path = file_path.relative_to(root).as_posix()
            rel_parts = file_path.relative_to(root).parts
            mem_id = make_memory_id(rel_path)

            try:
                st = file_path.stat()
            except OSError as exc:
                errors.append(f"{rel_path}: {exc}")
                continue

            size_bytes = int(st.st_size)
            mtime = float(st.st_mtime)

            prev = prev_by_rel.get(rel_path)
            if (
                not force_reprobe
                and prev is not None
                and int(prev.get("size_bytes", -1)) == size_bytes
                and abs(float(prev.get("mtime", 0.0)) - mtime) < 1.0
                and prev.get("video_codec") is not None
            ):
                entry = dict(prev)
                reused_count += 1
            else:
                info: Optional[MediaInfo] = None
                fmt_tags: Dict[str, Any] = {}
                try:
                    info, fmt_tags = self.probe_fn(file_path)
                    probed_count += 1
                except Exception as exc:
                    errors.append(f"probe {rel_path}: {exc}")

                video_codec = info.video.codec_name if (info and info.video) else ""
                width = info.video.width if (info and info.video) else 0
                height = info.video.height if (info and info.video) else 0
                audio_codec = info.audio_streams[0].codec_name if (info and info.audio_streams) else ""
                duration_sec = round(info.duration_sec, 1) if info else 0.0
                playback_mode = decide_playback(info).mode if info else "passthrough"

                date_est = estimate_year_and_date(
                    rel_path=rel_path,
                    format_tags=fmt_tags,
                    mtime=mtime,
                    video_codec=video_codec,
                )
                location, country, loc_source = estimate_location(rel_path, fmt_tags)
                category = estimate_category(rel_path, location=location)
                collection = derive_collection(rel_parts)
                title = build_display_title(rel_parts, file_path.stem, collection)
                is_raw = detect_is_raw(rel_path, file_path.stem)
                tags = extract_tags(rel_path, collection, location, category)

                entry = {
                    "id": mem_id,
                    "rel_path": rel_path,
                    "file_path": str(file_path),
                    "filename": file_path.name,
                    "title": title,
                    "collection": collection,
                    "category": category,
                    "year": date_est["year"],
                    "date": date_est["date"],
                    "year_source": date_est["year_source"],
                    "year_confidence": date_est["year_confidence"],
                    "year_note": date_est["year_note"],
                    "location": location,
                    "country": country,
                    "location_source": loc_source,
                    "tags": tags,
                    "is_raw": is_raw,
                    "duration_sec": duration_sec,
                    "size_bytes": size_bytes,
                    "size_mb": round(size_bytes / (1024 * 1024), 1),
                    "video_codec": video_codec,
                    "audio_codec": audio_codec,
                    "width": width,
                    "height": height,
                    "playback_mode": playback_mode,
                    "mtime": mtime,
                    "manual_override": False,
                }

            # Apply any saved user overrides so manual edits survive rescans
            ov = overrides.get(mem_id)
            if ov:
                for k in ("title", "year", "date", "location", "country", "category", "collection", "tags", "is_raw"):
                    if k in ov:
                        entry[k] = ov[k]
                if "year" in ov:
                    entry["year_source"] = "manual"
                    entry["year_confidence"] = "high"
                    entry["year_note"] = ""
                if "location" in ov:
                    entry["location_source"] = "manual"
                entry["manual_override"] = True

            # Generate thumbnail if requested & missing
            thumb_file = self.thumbs_dir / f"{mem_id}.jpg"
            if generate_thumbs and not thumb_file.is_file():
                if generate_memory_thumbnail(file_path, thumb_file, duration_sec=float(entry.get("duration_sec") or 0.0)):
                    thumbs_generated += 1
            entry["has_thumb"] = thumb_file.is_file()
            entry["thumb_url"] = f"/api/memories/thumb/{mem_id}.jpg"

            items.append(entry)

        def _natural_key(text: str) -> List[Any]:
            return [int(tok) if tok.isdigit() else tok.lower() for tok in re.split(r"(\d+)", text)]

        # Default sort: newest year first, then collection, then natural relative path (keeps disc 1 parts 1..10 in order)
        items.sort(
            key=lambda x: (
                -(int(x.get("year") or 0)),
                str(x.get("collection") or ""),
                _natural_key(str(x.get("rel_path") or x.get("filename") or "")),
            )
        )

        payload = {
            "version": 1,
            "root_dir": str(root),
            "generated_at": time.time(),
            "total_count": len(items),
            "user_overrides": overrides,
            "items": items,
        }
        self._save_raw(payload)
        mem_logger.info(
            "Memories index updated: %d videos (%d probed, %d reused, %d thumbs, %d errors)",
            len(items),
            probed_count,
            reused_count,
            thumbs_generated,
            len(errors),
        )
        return {
            "total_count": len(items),
            "probed": probed_count,
            "reused": reused_count,
            "thumbs_generated": thumbs_generated,
            "errors": errors[:20],
            "index_path": str(self.index_path),
        }

    def get_item(self, memory_id: str) -> Optional[Dict[str, Any]]:
        data = self._load_raw()
        for item in data.get("items", []):
            if item.get("id") == memory_id:
                return dict(item)
        return None

    def update_item(self, memory_id: str, patch: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Persist manual user edits for a memory item into the index & overrides map."""
        allowed = {"title", "year", "date", "location", "country", "category", "collection", "tags", "is_raw"}
        clean_patch = {k: v for k, v in patch.items() if k in allowed and v is not None}
        if not clean_patch:
            return self.get_item(memory_id)

        with self._lock:
            data = self._load_raw()
            target = None
            for item in data.get("items", []):
                if item.get("id") == memory_id:
                    target = item
                    break
            if target is None:
                return None

            overrides = dict(data.get("user_overrides") or {})
            ov = dict(overrides.get(memory_id) or {})

            for k, v in clean_patch.items():
                if k == "year":
                    v = int(v)
                    target["year_source"] = "manual"
                    target["year_confidence"] = "high"
                    target["year_note"] = ""
                    if "date" not in clean_patch:
                        target["date"] = str(v)
                        ov["date"] = str(v)
                elif k == "location":
                    target["location_source"] = "manual"
                elif k == "tags" and isinstance(v, str):
                    v = [t.strip() for t in v.split(",") if t.strip()]
                target[k] = v
                ov[k] = v

            target["manual_override"] = True
            overrides[memory_id] = ov
            data["user_overrides"] = overrides
            self._save_raw(data)
            return dict(target)

    def ensure_thumbnail(self, memory_id: str) -> Optional[Path]:
        thumb_path = self.thumbs_dir / f"{memory_id}.jpg"
        if thumb_path.is_file():
            return thumb_path
        item = self.get_item(memory_id)
        if not item:
            return None
        fp = Path(str(item.get("file_path") or ""))
        if generate_memory_thumbnail(fp, thumb_path, duration_sec=float(item.get("duration_sec") or 0.0)):
            return thumb_path
        return None

    def query(
        self,
        q: str = "",
        year: Optional[int] = None,
        location: str = "",
        category: str = "",
        collection: str = "",
        include_raw: bool = False,
    ) -> Dict[str, Any]:
        """Return filtered memories + facets (years, locations, categories, collections)."""
        data = self._load_raw()
        all_items: List[Dict[str, Any]] = list(data.get("items") or [])

        # Compute facets over non-raw (or all if include_raw) so filter dropdowns stay accurate
        facet_pool = all_items if include_raw else [it for it in all_items if not it.get("is_raw")]
        years = sorted({int(it["year"]) for it in facet_pool if it.get("year")}, reverse=True)
        locations = sorted({str(it["location"]) for it in facet_pool if it.get("location")})
        categories = sorted({str(it["category"]) for it in facet_pool if it.get("category")})
        collections = sorted({str(it["collection"]) for it in facet_pool if it.get("collection")})
        raw_count = sum(1 for it in all_items if it.get("is_raw"))

        q_low = q.strip().lower()
        loc_low = location.strip().lower()
        cat_low = category.strip().lower()
        col_low = collection.strip().lower()

        filtered: List[Dict[str, Any]] = []
        for it in facet_pool:
            if year is not None and int(it.get("year") or 0) != year:
                continue
            if loc_low and loc_low not in str(it.get("location") or "").lower():
                continue
            if cat_low and cat_low != str(it.get("category") or "").lower():
                continue
            if col_low and col_low != str(it.get("collection") or "").lower():
                continue
            if q_low:
                haystack = " ".join(
                    [
                        str(it.get("title") or ""),
                        str(it.get("collection") or ""),
                        str(it.get("location") or ""),
                        str(it.get("category") or ""),
                        str(it.get("year") or ""),
                        str(it.get("filename") or ""),
                        " ".join(it.get("tags") or []),
                    ]
                ).lower()
                if q_low not in haystack:
                    continue
            filtered.append(it)

        total_duration_sec = sum(float(it.get("duration_sec") or 0.0) for it in filtered)
        return {
            "items": filtered,
            "count": len(filtered),
            "total_indexed": len(all_items),
            "raw_count": raw_count,
            "total_duration_sec": round(total_duration_sec, 1),
            "facets": {
                "years": years,
                "locations": locations,
                "categories": categories,
                "collections": collections,
            },
            "memories_dir": str(self.memories_dir),
            "memories_dir_available": self.memories_dir.is_dir(),
            "index_path": str(self.index_path),
            "generated_at": data.get("generated_at", 0.0),
        }
