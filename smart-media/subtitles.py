"""Hebrew subtitle discovery and download (OpenSubtitles v3 + optional REST API v1).

Automatically fetches clean UTF-8 `.srt` Hebrew subtitles so Samsung QE65Q80T
renders crisp native subtitles via DLNA `CaptionInfoEx` without burning PGS.
"""

from __future__ import annotations

import array
from concurrent.futures import ThreadPoolExecutor
import io
import json
import math
import os
import re
import subprocess
import urllib.parse
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple


OPENSUBTITLES_V3_BASE = "https://opensubtitles-v3.strem.io"
OPENSUBTITLES_API_BASE = "https://api.opensubtitles.com/api/v1"
WIZDOM_BASE = "https://wizdom.xyz"
DEFAULT_USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) smart-media/1.0"

_RE_SRT_TIMECODE = re.compile(r"\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{2}:\d{2}:\d{2}[,.]\d{3}")
_RE_SRT_TIMECODE_LINE = re.compile(
    r"^\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})\s*-->\s*(\d{2}):(\d{2}):(\d{2})[,.](\d{3})(.*)$"
)
_RE_TOKENS = re.compile(r"[a-z0-9]+", re.IGNORECASE)
_RE_HEBREW = re.compile(r"[\u0590-\u05FF]")
_RE_OPEN_TAGS = re.compile(r"^((?:<(?:i|b|u|font[^>]*)>\s*)*)", re.IGNORECASE)
_RE_CLOSE_TAGS = re.compile(r"((?:\s*</(?:i|b|u|font)>)*)$", re.IGNORECASE)
_RE_LEADING_FLIPPED_PUNCT = re.compile(r"^(\.{2,3}|[?!]+|[.,:;]+)\s*(?=[\u0590-\u05FF\"'״׳])")
_RE_TRAILING_LOGICAL_PUNCT = re.compile(r"[\u0590-\u05FF\"'״׳]\s*(\.{2,3}|[?!]+|[.,:;]+)$")
_RE_TRAILING_DIALOG_DASH = re.compile(r"\s*-\s*$")


@dataclass
class SubtitleCandidate:
    sub_id: str
    lang: str
    url: str
    source: str = "opensubtitles_v3"
    release_name: str = ""
    fps: float = 0.0
    score: float = 0.0


def decode_hebrew_srt_bytes(raw: bytes) -> str:
    """Decode subtitle bytes cleanly to UTF-8 text (handles UTF-8 BOM and Windows-1255)."""
    for enc in ("utf-8-sig", "utf-8", "cp1255", "iso-8859-8"):
        try:
            text = raw.decode(enc)
            if _RE_SRT_TIMECODE.search(text):
                return text
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def is_valid_srt(text: str) -> bool:
    """Verify the downloaded content contains valid SRT timestamp cues."""
    return bool(_RE_SRT_TIMECODE.search(text))


def _format_srt_timestamp(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000.0)))
    hours, rem = divmod(ms_total, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, ms = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{ms:03d}"


def shift_srt_timestamps(text: str, offset_sec: float) -> str:
    """Subtract `offset_sec` from every SRT cue and drop cues ending before 0.

    - Positive `offset_sec` shifts cues EARLIER (used for Audio-Only Remux MPEG-TS
      `base_start_sec` resume/seek sync, or negative user subtitle offset).
    - Negative `offset_sec` shifts cues LATER (used for positive user subtitle offset).
    """
    if abs(offset_sec) <= 0.01:
        return text

    blocks = re.split(r"\n\s*\n", text.replace("\r\n", "\n").replace("\r", "\n").strip())
    out_blocks: List[str] = []
    cue_num = 1

    for block in blocks:
        lines = [ln for ln in block.splitlines()]
        if not lines:
            continue
        tc_idx = -1
        m_tc = None
        for idx, ln in enumerate(lines[:3]):
            m = _RE_SRT_TIMECODE_LINE.match(ln)
            if m:
                tc_idx = idx
                m_tc = m
                break
        if m_tc is None:
            continue

        start_s = (
            int(m_tc.group(1)) * 3600
            + int(m_tc.group(2)) * 60
            + int(m_tc.group(3))
            + int(m_tc.group(4)) / 1000.0
            - offset_sec
        )
        end_s = (
            int(m_tc.group(5)) * 3600
            + int(m_tc.group(6)) * 60
            + int(m_tc.group(7))
            + int(m_tc.group(8)) / 1000.0
            - offset_sec
        )
        if end_s <= 0.05:
            continue
        start_s = max(0.0, start_s)
        tail = m_tc.group(9) or ""
        cue_text = lines[tc_idx + 1 :]
        if not cue_text:
            continue

        new_tc = f"{_format_srt_timestamp(start_s)} --> {_format_srt_timestamp(end_s)}{tail}"
        out_blocks.append("\n".join([str(cue_num), new_tc, *cue_text]))
        cue_num += 1

    return ("\n\n".join(out_blocks) + "\n") if out_blocks else text


def write_shifted_subtitle(src_path: Path, offset_sec: float, dest_path: Path) -> Path:
    """Create a shifted UTF-8 SRT file subtracting `offset_sec` from every cue."""
    raw = src_path.read_text(encoding="utf-8", errors="replace")
    shifted = shift_srt_timestamps(raw, offset_sec)
    dest_path.write_text(shifted, encoding="utf-8")
    return dest_path


def apply_subtitle_timing(
    src_path: Path,
    dest_path: Path,
    base_start_sec: float = 0.0,
    user_offset_sec: float = 0.0,
) -> Path:
    """Write a timed UTF-8 SRT combining MPEG-TS `base_start_sec` and user `+/-` sync offset.

    Positive `user_offset_sec` delays subtitles (moves them later).
    Negative `user_offset_sec` advances subtitles (moves them earlier).
    """
    effective_subtract = float(base_start_sec) - float(user_offset_sec)
    return write_shifted_subtitle(src_path, effective_subtract, dest_path)


def write_blank_subtitle(dest_path: Path) -> Path:
    """Write a valid silent 1-cue SRT so Samsung Tizen overrides internal MKV subtitles when Off."""
    dest_path.parent.mkdir(parents=True, exist_ok=True)
    # 1ms blank cue at t=0 forces Tizen to select external track instead of embedded English MKV track
    dest_path.write_text("1\n00:00:00,000 --> 00:00:00,001\n \n\n", encoding="utf-8")
    return dest_path


def parse_srt_intervals(text: str) -> List[Tuple[float, float]]:
    """Extract all (start_sec, end_sec) cue intervals from SRT text."""
    intervals: List[Tuple[float, float]] = []
    for ln in text.replace("\r\n", "\n").replace("\r", "\n").splitlines():
        m = _RE_SRT_TIMECODE_LINE.match(ln)
        if not m:
            continue
        s = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + int(m.group(3)) + int(m.group(4)) / 1000.0
        e = int(m.group(5)) * 3600 + int(m.group(6)) * 60 + int(m.group(7)) + int(m.group(8)) / 1000.0
        if e > s:
            intervals.append((s, e))
    return intervals


def correlate_speech_and_subtitles(
    speech_activity: Sequence[float],
    srt_intervals: Sequence[Tuple[float, float]],
    window_start_sec: float,
    frame_sec: float = 0.1,
    max_shift_sec: float = 15.0,
) -> Dict[str, Any]:
    """Estimate subtitle sync offset (seconds) by cross-correlating audio speech activity with SRT cues.

    Returns `offset_sec` in the same convention as `user_offset_sec`:
    - Positive `offset_sec` means subtitles were TOO EARLY and should be delayed (+offset_sec).
    - Negative `offset_sec` means subtitles were TOO LATE and should be advanced (-offset_sec).
    """
    n_frames = len(speech_activity)
    if n_frames < 50 or not srt_intervals:
        return {"offset_sec": 0.0, "confidence": 0.0, "cues_analyzed": 0}

    win_end = window_start_sec + n_frames * frame_sec
    relevant = [
        (s, e)
        for s, e in srt_intervals
        if e >= (window_start_sec - max_shift_sec) and s <= (win_end + max_shift_sec)
    ]
    if len(relevant) < 2:
        return {"offset_sec": 0.0, "confidence": 0.0, "cues_analyzed": len(relevant)}

    # Build padded subtitle activity grid covering [window_start - max_shift, win_end + max_shift]
    max_lag = int(round(max_shift_sec / frame_sec))
    pad_start = window_start_sec - max_lag * frame_sec
    grid_len = n_frames + 2 * max_lag
    sub_grid = [0.0] * grid_len
    for s, e in relevant:
        i0 = max(0, int(math.floor((s - pad_start) / frame_sec)))
        i1 = min(grid_len, int(math.ceil((e - pad_start) / frame_sec)))
        for idx in range(i0, i1):
            sub_grid[idx] = 1.0

    # Zero-mean normalize audio speech activity
    a_mean = sum(speech_activity) / n_frames
    a_norm = [v - a_mean for v in speech_activity]
    a_energy = math.sqrt(sum(v * v for v in a_norm))
    if a_energy <= 1e-6:
        return {"offset_sec": 0.0, "confidence": 0.0, "cues_analyzed": len(relevant)}

    best_lag = 0
    best_corr = -1e9
    second_best = -1e9

    # Candidate user_offset = lag * frame_sec:
    # Shifted cue time is (t_srt + lag*frame_sec) ~= t_audio -> t_srt ~= t_audio - lag*frame_sec.
    # In sub_grid, index for (window_start + i*frame_sec - lag*frame_sec) is (max_lag - lag + i).
    for lag in range(-max_lag, max_lag + 1):
        base = max_lag - lag
        s_slice = sub_grid[base : base + n_frames]
        s_mean = sum(s_slice) / n_frames
        dot = 0.0
        s_sq = 0.0
        for i in range(n_frames):
            sv = s_slice[i] - s_mean
            dot += a_norm[i] * sv
            s_sq += sv * sv
        if s_sq <= 1e-6:
            continue
        corr = dot / (a_energy * math.sqrt(s_sq))
        if corr > best_corr:
            second_best = best_corr
            best_corr = corr
            best_lag = lag
        elif corr > second_best:
            second_best = corr

    if best_corr <= 0.02:
        return {"offset_sec": 0.0, "confidence": 0.0, "cues_analyzed": len(relevant)}

    # Confidence reflects correlation strength (0..1)
    confidence = max(0.0, min(1.0, best_corr * 1.6))
    return {
        "offset_sec": round(best_lag * frame_sec, 1),
        "confidence": round(confidence, 2),
        "correlation": round(best_corr, 3),
        "cues_analyzed": len(relevant),
    }


def extract_speech_activity_from_stream(
    stream_url: str,
    start_sec: float = 60.0,
    duration_sec: float = 90.0,
    frame_sec: float = 0.1,
    ffmpeg_bin: str = "ffmpeg",
    timeout: float = 25.0,
) -> List[float]:
    """Decode a short 8kHz mono PCM window via FFmpeg and compute 100ms speech-activity frames."""
    sample_rate = 8000
    cmd = [
        ffmpeg_bin,
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        f"{max(0.0, start_sec):.2f}",
        "-t",
        f"{max(10.0, duration_sec):.2f}",
        "-i",
        stream_url,
        "-vn",
        "-sn",
        "-ac",
        "1",
        "-ar",
        str(sample_rate),
        "-af",
        "highpass=f=220,lowpass=f=3400",
        "-f",
        "s16le",
        "pipe:1",
    ]
    proc = subprocess.run(cmd, capture_output=True, timeout=timeout, check=False)
    pcm = proc.stdout
    if not pcm or len(pcm) < 4000:
        return []

    samples = array.array("h")
    usable = len(pcm) - (len(pcm) % 2)
    samples.frombytes(pcm[:usable])
    if len(samples) < sample_rate:
        return []

    spf = max(1, int(round(sample_rate * frame_sec)))
    energies: List[float] = []
    for i in range(0, len(samples) - spf + 1, spf):
        seg = samples[i : i + spf]
        rms = math.sqrt(sum(v * v for v in seg) / float(spf))
        energies.append(rms)

    if not energies:
        return []

    sorted_e = sorted(energies)
    noise_floor = sorted_e[int(len(sorted_e) * 0.35)]
    peak = sorted_e[int(len(sorted_e) * 0.92)]
    threshold = max(noise_floor * 1.8, noise_floor + (peak - noise_floor) * 0.22, 80.0)
    return [1.0 if e >= threshold else 0.0 for e in energies]


def estimate_audio_subtitle_offset(
    stream_url: str,
    srt_path: Path,
    window_start_sec: float = 60.0,
    window_duration_sec: float = 90.0,
    max_shift_sec: float = 15.0,
    ffmpeg_bin: str = "ffmpeg",
) -> Dict[str, Any]:
    """End-to-end Audio-to-Subtitle auto-sync using FFmpeg speech envelope + SRT cross-correlation."""
    raw = srt_path.read_text(encoding="utf-8", errors="replace")
    intervals = parse_srt_intervals(raw)
    if not intervals:
        return {"offset_sec": 0.0, "confidence": 0.0, "cues_analyzed": 0, "reason": "No SRT cues found."}

    # Choose a window that actually contains dialogue cues if window_start_sec is quiet
    eff_start = max(0.0, float(window_start_sec))
    cues_in_win = [1 for s, e in intervals if eff_start <= s <= eff_start + window_duration_sec]
    if len(cues_in_win) < 4:
        # Fall back to where dialogue begins in the SRT
        eff_start = max(0.0, intervals[min(3, len(intervals) - 1)][0] - 5.0)

    speech = extract_speech_activity_from_stream(
        stream_url=stream_url,
        start_sec=eff_start,
        duration_sec=window_duration_sec,
        frame_sec=0.1,
        ffmpeg_bin=ffmpeg_bin,
    )
    if not speech:
        return {"offset_sec": 0.0, "confidence": 0.0, "cues_analyzed": 0, "reason": "Audio extraction returned no data."}

    result = correlate_speech_and_subtitles(
        speech_activity=speech,
        srt_intervals=intervals,
        window_start_sec=eff_start,
        frame_sec=0.1,
        max_shift_sec=max_shift_sec,
    )
    result["window_start_sec"] = round(eff_start, 1)
    return result


def _split_html_wrappers(line: str) -> tuple[str, str, str]:
    m_open = _RE_OPEN_TAGS.match(line)
    prefix = m_open.group(1) if m_open else ""
    rest = line[len(prefix):]
    m_close = _RE_CLOSE_TAGS.search(rest)
    suffix = m_close.group(1) if m_close else ""
    core = rest[: len(rest) - len(suffix)] if suffix else rest
    return prefix, core, suffix


def fix_hebrew_srt_punctuation(text: str) -> str:
    """Auto-detect and fix Israeli legacy visual-flipped SRT punctuation for RTL TVs.

    Many Hebrew subtitles on OpenSubtitles (Qsubs/Torec/Ktuvit) put sentence-ending
    punctuation at the start of the line (e.g. `?מה זה אומר`, `.שלום`, `...רגע`)
    as an old hack for LTR players. Modern RTL TVs like Samsung QE65Q80T display
    those marks on the wrong (right) side unless restored to logical order (`מה זה אומר?`).
    Already-logical Hebrew subtitles are detected and left untouched.
    """
    lines = text.splitlines()
    leading_count = 0
    trailing_count = 0

    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.isdigit() or "-->" in stripped or not _RE_HEBREW.search(stripped):
            continue
        _, core, _ = _split_html_wrappers(stripped)
        if _RE_LEADING_FLIPPED_PUNCT.match(core):
            leading_count += 1
        if _RE_TRAILING_LOGICAL_PUNCT.search(core):
            trailing_count += 1

    # Only transform when file clearly uses visual-flipped punctuation
    if leading_count < 3 or leading_count <= trailing_count * 1.5:
        return text

    fixed_lines: List[str] = []
    for line in lines:
        stripped = line.strip()
        if not stripped or stripped.isdigit() or "-->" in stripped or not _RE_HEBREW.search(stripped):
            fixed_lines.append(line)
            continue

        prefix, core, suffix = _split_html_wrappers(stripped)

        # Move trailing dialog dash ("שלום -") back to leading ("- שלום")
        has_trailing_dash = False
        if _RE_TRAILING_DIALOG_DASH.search(core) and not core.startswith("-"):
            core = _RE_TRAILING_DIALOG_DASH.sub("", core).rstrip()
            has_trailing_dash = True

        # Move leading flipped punctuation ("?מה זה אומר" / "...פנים") to logical end
        m_lead = _RE_LEADING_FLIPPED_PUNCT.match(core)
        if m_lead:
            punct = m_lead.group(1)
            # Flip multi-char pairs like "!?" -> "?!" if needed
            rest = core[m_lead.end():]
            core = f"{rest}{punct}"

        if has_trailing_dash:
            core = f"- {core}"

        fixed_lines.append(f"{prefix}{core}{suffix}")

    return "\n".join(fixed_lines)


def _score_subtitle_match(
    candidate: SubtitleCandidate,
    release_hint: str = "",
) -> float:
    """Score a Hebrew subtitle candidate against the chosen video release name."""
    score = 10.0
    rel = candidate.release_name.lower()
    hint = release_hint.lower()

    if hint and rel:
        hint_tokens = {t for t in _RE_TOKENS.findall(hint) if len(t) >= 3}
        rel_tokens = {t for t in _RE_TOKENS.findall(rel) if len(t) >= 3}
        overlap = hint_tokens & rel_tokens
        score += min(len(overlap) * 2.5, 15.0)

    # Prefer modern BluRay / WEB-DL syncs over old DVD / TS syncs
    if any(k in rel for k in ("bluray", "bdrip", "brrip", "remux", "2160p", "1080p")):
        score += 5.0
    elif any(k in rel for k in ("web-dl", "webdl", "webrip")):
        score += 4.0
    if any(k in rel for k in ("telesync", "cam", "ts.", "cd1", "cd2")):
        score -= 8.0

    # Prefer 23.976 / 24 fps (standard HD/4K movie cadence) over 25 fps PAL DVD
    if 23.9 <= candidate.fps <= 24.1:
        score += 3.0
    elif candidate.fps >= 24.9:
        score -= 2.0

    # Slight priority boost for Wizdom curated Israeli Hebrew translations
    if candidate.source == "wizdom" and candidate.lang == "heb":
        score += 3.5

    return round(score, 2)


def fetch_wizdom_subtitles(
    imdb_id: str,
    media_type: str = "movie",
    season: Optional[int] = None,
    episode: Optional[int] = None,
    release_hint: str = "",
    base_url: str = WIZDOM_BASE,
    timeout: float = 8.0,
) -> List[SubtitleCandidate]:
    """Fetch curated Israeli Hebrew subtitles from Wizdom (wizdom.xyz) by IMDb ID."""
    params: Dict[str, str] = {"action": "by_id", "imdb": imdb_id.strip()}
    if media_type == "series" and season is not None and episode is not None:
        params["season"] = str(int(season))
        params["episode"] = str(int(episode))

    url = f"{base_url.rstrip('/')}/api/search?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(
        url,
        headers={"User-Agent": DEFAULT_USER_AGENT, "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="replace"))

    if not isinstance(data, list):
        return []

    candidates: List[SubtitleCandidate] = []
    seen_ids: set[str] = set()
    for item in data:
        if not isinstance(item, dict):
            continue
        raw_id = item.get("id")
        if not raw_id:
            continue
        sid = str(raw_id).strip()
        if not sid or sid in seen_ids:
            continue
        seen_ids.add(sid)
        rel_name = str(item.get("versioname") or item.get("version") or f"Wizdom #{sid}").strip()
        cand = SubtitleCandidate(
            sub_id=f"wizdom_{sid}",
            lang="heb",
            url=f"{base_url.rstrip('/')}/api/files/sub/{sid}",
            source="wizdom",
            release_name=rel_name,
            fps=0.0,
        )
        cand.score = _score_subtitle_match(cand, release_hint=release_hint)
        candidates.append(cand)

    candidates.sort(key=lambda c: c.score, reverse=True)
    return candidates


def fetch_all_subtitles(
    imdb_id: str,
    media_type: str = "movie",
    season: Optional[int] = None,
    episode: Optional[int] = None,
    release_hint: str = "",
    languages: tuple[str, ...] = ("heb", "eng"),
    timeout: float = 10.0,
) -> List[SubtitleCandidate]:
    """Query Wizdom (Hebrew) + OpenSubtitles v3 in parallel and merge by language & match score."""
    want_heb = any(l.lower() in ("heb", "he", "hebrew") for l in languages)
    results: List[SubtitleCandidate] = []

    def _run_wizdom() -> List[SubtitleCandidate]:
        if not want_heb:
            return []
        try:
            return fetch_wizdom_subtitles(
                imdb_id=imdb_id,
                media_type=media_type,
                season=season,
                episode=episode,
                release_hint=release_hint,
                timeout=min(timeout, 8.0),
            )
        except Exception:
            return []

    def _run_osv3() -> List[SubtitleCandidate]:
        try:
            return fetch_opensubtitles_v3(
                imdb_id=imdb_id,
                media_type=media_type,
                season=season,
                episode=episode,
                release_hint=release_hint,
                timeout=timeout,
                languages=languages,
            )
        except Exception:
            return []

    with ThreadPoolExecutor(max_workers=2) as pool:
        f_wiz = pool.submit(_run_wizdom)
        f_os = pool.submit(_run_osv3)
        results.extend(f_wiz.result())
        results.extend(f_os.result())

    # Deduplicate by URL and sort Hebrew first, then score descending
    deduped: List[SubtitleCandidate] = []
    seen_urls: set[str] = set()
    for c in results:
        if c.url in seen_urls:
            continue
        seen_urls.add(c.url)
        deduped.append(c)

    lang_order = {("heb" if l.lower() in ("heb", "he", "hebrew") else "eng"): idx for idx, l in enumerate(languages)}
    deduped.sort(key=lambda c: (lang_order.get(c.lang, 99), -c.score))
    return deduped


def fetch_opensubtitles_v3(
    imdb_id: str,
    media_type: str = "movie",
    season: Optional[int] = None,
    episode: Optional[int] = None,
    release_hint: str = "",
    base_url: str = OPENSUBTITLES_V3_BASE,
    timeout: float = 12.0,
    languages: tuple[str, ...] = ("heb",),
) -> List[SubtitleCandidate]:
    """Fetch subtitle candidates from OpenSubtitles v3 (filtered to requested languages)."""
    if media_type == "series" and season is not None and episode is not None:
        sub_target = f"{imdb_id}:{season}:{episode}"
    else:
        sub_target = imdb_id

    url = f"{base_url.rstrip('/')}/subtitles/{media_type}/{sub_target}.json"
    req = urllib.request.Request(
        url,
        headers={"User-Agent": DEFAULT_USER_AGENT, "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="replace"))

    lang_aliases = {
        "heb": "heb",
        "he": "heb",
        "hebrew": "heb",
        "eng": "eng",
        "en": "eng",
        "english": "eng",
    }
    allowed = {lang_aliases.get(l.lower(), l.lower()) for l in languages}

    candidates: List[SubtitleCandidate] = []
    for item in data.get("subtitles") or []:
        raw_lang = str(item.get("lang") or "").lower()
        norm_lang = lang_aliases.get(raw_lang, raw_lang)
        if norm_lang not in allowed:
            continue
        sub_url = str(item.get("url") or "").strip()
        if not sub_url:
            continue
        rel_name = str(
            item.get("movieReleaseName")
            or item.get("subtitleFileName")
            or item.get("id")
            or ""
        )
        fps_milli = item.get("fpsMilli")
        fps = float(fps_milli) / 1000.0 if fps_milli else 0.0
        cand = SubtitleCandidate(
            sub_id=str(item.get("id") or ""),
            lang=norm_lang,
            url=sub_url,
            source="opensubtitles_v3",
            release_name=rel_name,
            fps=fps,
        )
        cand.score = _score_subtitle_match(cand, release_hint=release_hint)
        candidates.append(cand)

    # Sort Hebrew first (when both requested), then by match score descending
    lang_order = {lang: idx for idx, lang in enumerate(languages)}
    candidates.sort(key=lambda c: (lang_order.get(c.lang, 99), -c.score))
    return candidates


def fetch_opensubtitles_api(
    imdb_id: str,
    api_key: str,
    season: Optional[int] = None,
    episode: Optional[int] = None,
    release_hint: str = "",
    timeout: float = 12.0,
) -> List[SubtitleCandidate]:
    """Optional official OpenSubtitles REST API v1 lookup when API key is configured."""
    numeric_imdb = imdb_id.lower().lstrip("t")
    params = {"imdb_id": numeric_imdb, "languages": "he"}
    if season is not None:
        params["season_number"] = str(season)
    if episode is not None:
        params["episode_number"] = str(episode)

    url = f"{OPENSUBTITLES_API_BASE}/subtitles?{urllib.parse.urlencode(params)}"
    req = urllib.request.Request(
        url,
        headers={
            "Api-Key": api_key,
            "User-Agent": "smart-media v1.0",
            "Accept": "application/json",
        },
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8", errors="replace"))

    candidates: List[SubtitleCandidate] = []
    for item in data.get("data") or []:
        attrs = item.get("attributes") or {}
        files = attrs.get("files") or []
        if not files:
            continue
        file_id = files[0].get("file_id")
        if not file_id:
            continue
        cand = SubtitleCandidate(
            sub_id=str(file_id),
            lang="heb",
            url=f"opensubtitles_file_id:{file_id}",
            source="opensubtitles_api",
            release_name=str(attrs.get("release") or files[0].get("file_name") or ""),
            fps=float(attrs.get("fps") or 0.0),
        )
        cand.score = _score_subtitle_match(cand, release_hint=release_hint)
        candidates.append(cand)

    candidates.sort(key=lambda c: c.score, reverse=True)
    return candidates


def download_subtitle(
    candidate: SubtitleCandidate,
    dest_dir: Path,
    filename_stem: str = "subtitle",
    timeout: float = 15.0,
) -> Path:
    """Download, decode to clean UTF-8, validate SRT format, and save to disk."""
    if not candidate.url.startswith("http"):
        raise ValueError(f"Unsupported subtitle URL for direct download: {candidate.url}")

    req = urllib.request.Request(
        candidate.url,
        headers={"User-Agent": DEFAULT_USER_AGENT},
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        raw = resp.read()

    # Unpack ZIP archive automatically (e.g., Wizdom returns .zip containing .srt)
    if len(raw) >= 4 and raw[:2] == b"PK":
        with zipfile.ZipFile(io.BytesIO(raw)) as zf:
            srt_names = [
                n for n in zf.namelist()
                if n.lower().endswith(".srt") and not n.startswith("__MACOSX/")
            ]
            if not srt_names:
                raise ValueError(f"ZIP archive for subtitle ({candidate.sub_id}) contains no .srt file.")
            raw = zf.read(srt_names[0])

    text = decode_hebrew_srt_bytes(raw)
    if not is_valid_srt(text):
        raise ValueError(f"Downloaded subtitle ({candidate.sub_id}) is not valid SRT.")

    # Normalize line endings to LF, auto-fix legacy flipped Israeli punctuation, and write clean UTF-8
    normalized = text.replace("\r\n", "\n").replace("\r", "\n").strip()
    normalized = fix_hebrew_srt_punctuation(normalized) + "\n"
    dest_dir.mkdir(parents=True, exist_ok=True)
    safe_stem = re.sub(r"[^A-Za-z0-9._-]+", "_", filename_stem).strip("_") or "subtitle"
    out_path = dest_dir / f"{safe_stem}_he.srt"
    out_path.write_text(normalized, encoding="utf-8")
    return out_path


def fetch_and_download_hebrew_subtitle(
    imdb_id: str,
    dest_dir: Path,
    media_type: str = "movie",
    season: Optional[int] = None,
    episode: Optional[int] = None,
    release_hint: str = "",
    filename_stem: Optional[str] = None,
    api_key: Optional[str] = None,
    max_attempts: int = 4,
) -> Optional[Path]:
    """Find best Hebrew subtitle (Wizdom + OpenSubtitles v3 in parallel) and save clean UTF-8 `.srt`."""
    candidates: List[SubtitleCandidate] = []
    try:
        candidates.extend(
            fetch_all_subtitles(
                imdb_id=imdb_id,
                media_type=media_type,
                season=season,
                episode=episode,
                release_hint=release_hint,
                languages=("heb",),
            )
        )
    except Exception:
        pass

    effective_key = api_key or os.getenv("OPENSUBTITLES_API_KEY", "").strip()
    if not candidates and effective_key:
        try:
            candidates.extend(
                fetch_opensubtitles_api(
                    imdb_id=imdb_id,
                    api_key=effective_key,
                    season=season,
                    episode=episode,
                    release_hint=release_hint,
                )
            )
        except Exception:
            pass

    stem = filename_stem or imdb_id
    for cand in candidates[:max_attempts]:
        if not cand.url.startswith("http"):
            continue
        try:
            return download_subtitle(cand, dest_dir=dest_dir, filename_stem=stem)
        except Exception:
            continue
    return None
