"""Quality Scorer tailored for Samsung QE65Q80T (Tizen 5.5) + Sennheiser Ambeo Plus.

Analyzes torrent titles and metadata to rank candidates by true playback quality
and P2P streamability while hard-blocking incompatible formats:
- Blocks Dolby Vision ONLY releases (no HDR10/HDR10+ fallback -> purple/green tint on Q80T)
- Blocks AV1 video releases (no hardware decode on QE65Q80T Tizen 5.5)
- Blocks CAM / TS / Screener low-quality rips
- Rewards HDR10+ (best on Q80T), HDR10, 4K high-bitrate, native E-AC3/Atmos, and healthy seeders
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Dict, List, Optional


@dataclass
class TorrentCandidate:
    title: str
    info_hash: str
    file_idx: Optional[int] = None
    size_bytes: int = 0
    seeders: int = 0
    provider: str = ""
    raw_description: str = ""
    magnet: str = ""
    trackers: List[str] = field(default_factory=list)
    languages: List[str] = field(default_factory=list)


@dataclass
class ParsedMediaTags:
    resolution: str = "unknown"
    hdr_formats: List[str] = field(default_factory=list)
    is_dv_only: bool = False
    video_codec: str = "unknown"
    audio_codec: str = "unknown"
    source_type: str = "unknown"
    is_cam_or_low: bool = False
    needs_audio_remux: bool = False
    estimated_bitrate_mbps: float = 0.0


@dataclass
class ScoredCandidate:
    candidate: TorrentCandidate
    tags: ParsedMediaTags
    score: float
    blocked: bool = False
    block_reason: str = ""
    breakdown: Dict[str, float] = field(default_factory=dict)

    @property
    def size_gb(self) -> float:
        return self.candidate.size_bytes / (1024 ** 3) if self.candidate.size_bytes > 0 else 0.0


# Regex patterns for release name & Torrentio metadata parsing
_RE_4K_EXPLICIT = re.compile(r"(?:\b2160p\b|\b4k\b|4\s*k)", re.IGNORECASE)
_RE_UHD = re.compile(r"\buhd\b", re.IGNORECASE)
_RE_1080P = re.compile(r"\b1080[pi]\b", re.IGNORECASE)
_RE_720P = re.compile(r"\b720p\b", re.IGNORECASE)
_RE_480P = re.compile(r"\b(?:480p|576p|dvdrip|sd)\b", re.IGNORECASE)

_RE_HDR10_PLUS = re.compile(r"(?:hdr10\+|hdr10plus|hdr\s*10\s*plus)", re.IGNORECASE)
_RE_HDR10 = re.compile(r"(?:\bhdr10\b|\bhdr\b(?!10\+))", re.IGNORECASE)
_RE_HLG = re.compile(r"\bhlg\b", re.IGNORECASE)
_RE_DV = re.compile(r"(?:\bdv\b|\bdovi\b|dolby[\s._-]*vision)", re.IGNORECASE)

_RE_AV1 = re.compile(r"\bav1\b", re.IGNORECASE)
_RE_HEVC = re.compile(r"(?:\bhevc\b|\bx265\b|\bh\.?265\b)", re.IGNORECASE)
_RE_H264 = re.compile(r"(?:\bh\.?264\b|\bx264\b|\bavc\b)", re.IGNORECASE)
_RE_VP9 = re.compile(r"\bvp9\b", re.IGNORECASE)
_RE_XVID = re.compile(r"\b(?:xvid|divx)\b", re.IGNORECASE)

_RE_TRUEHD = re.compile(r"(?:truehd|true[\s._-]*hd)", re.IGNORECASE)
_RE_DTS_HD_MA = re.compile(r"(?:dts[\s._-]*hd[\s._-]*ma|dts[\s._-]*x\b|dts[\s._-]*hd\b)", re.IGNORECASE)
_RE_DTS = re.compile(r"\bdts\b", re.IGNORECASE)
_RE_ATMOS = re.compile(r"\batmos\b", re.IGNORECASE)
_RE_EAC3 = re.compile(r"(?:\be[\s._-]*ac[\s._-]*3(?=\b|\d)|\bddp(?=\b|\d)|\bdd\+|dolby[\s._-]*digital[\s._-]*plus)", re.IGNORECASE)
_RE_AC3 = re.compile(r"(?:\bac[\s._-]*3(?=\b|\d)|\bdd[\s._-]*5\.?1\b|\bdd\b)", re.IGNORECASE)
_RE_AAC = re.compile(r"\baac(?=\b|\d)", re.IGNORECASE)
_RE_FLAC = re.compile(r"\bflac\b", re.IGNORECASE)
_RE_OPUS = re.compile(r"\bopus\b", re.IGNORECASE)

_RE_REMUX = re.compile(r"(?:\bremux\b|\bbdremux\b)", re.IGNORECASE)
_RE_BLURAY = re.compile(r"(?:blu[\s._-]*ray|\bbdrip\b|\bbrrip\b)", re.IGNORECASE)
_RE_WEBDL = re.compile(r"(?:web[\s._-]*dl\b)", re.IGNORECASE)
_RE_WEBRIP = re.compile(r"(?:web[\s._-]*rip\b|\bweb\b)", re.IGNORECASE)
_RE_HDTV = re.compile(r"\bhdtv\b", re.IGNORECASE)
_RE_CAM = re.compile(
    r"\b(?:cam|hdcam|camrip|ts|hdts|telesync|telecine|tc|screener|scr|dvdscr|r5|workprint)\b",
    re.IGNORECASE,
)

_RE_CYRILLIC = re.compile(r"[\u0400-\u04FF]")
_RE_ENG = re.compile(r"(?:\beng\b|\benglish\b|\bmulti\b|🇬🇧|🇺🇸)", re.IGNORECASE)
_RE_FOREIGN_DUB = re.compile(
    r"\b(?:vf2|vff|vfq|truefrench|french|français|dual[\s._-]*audio|dual|latino|castellano|italiano|dublado|bludv|ita[\s._-]*eng|cz[\s._,-]*eng|pl[\s._-]*ai|lektor|dubbing)\b",
    re.IGNORECASE,
)
_RE_MULTI_LANG = re.compile(r"\bmulti\b", re.IGNORECASE)


def estimate_bitrate_mbps(size_bytes: int, runtime_minutes: float = 120.0) -> float:
    """Estimate average total bitrate in Mbps from file size and runtime."""
    if size_bytes <= 0 or runtime_minutes <= 0:
        return 0.0
    seconds = runtime_minutes * 60.0
    return (size_bytes * 8.0) / (seconds * 1_000_000.0)


def parse_media_tags(
    title: str,
    raw_description: str = "",
    size_bytes: int = 0,
    runtime_minutes: float = 120.0,
) -> ParsedMediaTags:
    """Extract resolution, HDR, video/audio codecs, and source type from release text."""
    combined = f"{title} {raw_description}"

    # Resolution ("1080p UHD BluRay" is a 1080p encode sourced from a UHD disc, not 2160p)
    if _RE_4K_EXPLICIT.search(combined):
        resolution = "2160p"
    elif _RE_1080P.search(combined):
        resolution = "1080p"
    elif _RE_UHD.search(combined):
        resolution = "2160p"
    elif _RE_720P.search(combined):
        resolution = "720p"
    elif _RE_480P.search(combined):
        resolution = "480p"
    else:
        resolution = "unknown"

    # HDR formats
    hdr_formats: List[str] = []
    has_hdr10_plus = bool(_RE_HDR10_PLUS.search(combined))
    has_hdr10 = bool(_RE_HDR10.search(combined))
    has_hlg = bool(_RE_HLG.search(combined))
    has_dv = bool(_RE_DV.search(combined))

    if has_hdr10_plus:
        hdr_formats.append("HDR10+")
    if has_hdr10:
        hdr_formats.append("HDR10")
    if has_hlg:
        hdr_formats.append("HLG")
    if has_dv:
        hdr_formats.append("DV")

    # CRITICAL: Samsung QE65Q80T cannot display Dolby Vision without HDR10/HDR10+ fallback
    is_dv_only = has_dv and not (has_hdr10_plus or has_hdr10)

    # Video codec
    if _RE_AV1.search(combined):
        video_codec = "av1"
    elif _RE_HEVC.search(combined):
        video_codec = "hevc"
    elif _RE_H264.search(combined):
        video_codec = "h264"
    elif _RE_VP9.search(combined):
        video_codec = "vp9"
    elif _RE_XVID.search(combined):
        video_codec = "xvid"
    else:
        video_codec = "unknown"

    # Audio codec
    if _RE_TRUEHD.search(combined):
        audio_codec = "truehd"
    elif _RE_DTS_HD_MA.search(combined):
        audio_codec = "dts_hd_ma"
    elif _RE_DTS.search(combined):
        audio_codec = "dts"
    elif _RE_EAC3.search(combined):
        audio_codec = "eac3_atmos" if _RE_ATMOS.search(combined) else "eac3"
    elif _RE_ATMOS.search(combined):
        # Atmos without TrueHD usually means E-AC3 Atmos on WEB-DL
        audio_codec = "eac3_atmos"
    elif _RE_AC3.search(combined):
        audio_codec = "ac3"
    elif _RE_FLAC.search(combined):
        audio_codec = "flac"
    elif _RE_OPUS.search(combined):
        audio_codec = "opus"
    elif _RE_AAC.search(combined):
        audio_codec = "aac"
    else:
        audio_codec = "unknown"

    needs_audio_remux = audio_codec in ("truehd", "dts_hd_ma", "dts", "flac", "opus")

    # Source type
    is_cam_or_low = bool(_RE_CAM.search(title))
    if is_cam_or_low:
        source_type = "cam"
    elif _RE_REMUX.search(combined):
        source_type = "remux"
    elif _RE_BLURAY.search(combined):
        source_type = "bluray"
    elif _RE_WEBDL.search(combined):
        source_type = "web_dl"
    elif _RE_WEBRIP.search(combined):
        source_type = "webrip"
    elif _RE_HDTV.search(combined):
        source_type = "hdtv"
    else:
        source_type = "unknown"

    est_bitrate = estimate_bitrate_mbps(size_bytes, runtime_minutes)

    return ParsedMediaTags(
        resolution=resolution,
        hdr_formats=hdr_formats,
        is_dv_only=is_dv_only,
        video_codec=video_codec,
        audio_codec=audio_codec,
        source_type=source_type,
        is_cam_or_low=is_cam_or_low,
        needs_audio_remux=needs_audio_remux,
        estimated_bitrate_mbps=est_bitrate,
    )


def score_candidate(
    candidate: TorrentCandidate,
    runtime_minutes: float = 120.0,
    require_seeders: bool = True,
) -> ScoredCandidate:
    """Compute Samsung QE65Q80T compatibility and quality score for a torrent."""
    tags = parse_media_tags(
        title=candidate.title,
        raw_description=candidate.raw_description,
        size_bytes=candidate.size_bytes,
        runtime_minutes=runtime_minutes,
    )

    # Hard compatibility / quality blocks
    if tags.is_dv_only:
        return ScoredCandidate(
            candidate=candidate,
            tags=tags,
            score=-1.0,
            blocked=True,
            block_reason="Dolby Vision only (no HDR10/HDR10+ fallback) — unsupported by QE65Q80T",
        )
    if tags.video_codec == "av1":
        return ScoredCandidate(
            candidate=candidate,
            tags=tags,
            score=-1.0,
            blocked=True,
            block_reason="AV1 video codec — unsupported in hardware on QE65Q80T (Tizen 5.5)",
        )
    if tags.is_cam_or_low:
        return ScoredCandidate(
            candidate=candidate,
            tags=tags,
            score=-1.0,
            blocked=True,
            block_reason="Low-quality CAM/TS/Screener release",
        )
    if require_seeders and candidate.seeders <= 0:
        return ScoredCandidate(
            candidate=candidate,
            tags=tags,
            score=-1.0,
            blocked=True,
            block_reason="0 seeders (dead torrent)",
        )

    breakdown: Dict[str, float] = {}

    # 1. Resolution
    res_points = {"2160p": 40.0, "1080p": 24.0, "720p": 10.0, "480p": 2.0}.get(tags.resolution, 4.0)
    breakdown["resolution"] = res_points

    # 2. HDR Format (prefer HDR10+ on QE65Q80T)
    if "HDR10+" in tags.hdr_formats:
        hdr_points = 25.0
    elif "HDR10" in tags.hdr_formats:
        hdr_points = 18.0
    elif "HLG" in tags.hdr_formats:
        hdr_points = 10.0
    else:
        hdr_points = 4.0
    breakdown["hdr"] = hdr_points

    # 3. Source & Estimated Bitrate (optimized for smooth P2P 4K streaming)
    src_points = {
        "bluray": 13.0,
        "web_dl": 12.0,
        "remux": 11.0,
        "webrip": 6.0,
        "hdtv": 3.0,
    }.get(tags.source_type, 2.0)

    br = tags.estimated_bitrate_mbps
    br_points = 0.0
    if br > 0:
        if tags.resolution == "2160p":
            if 12.0 <= br <= 35.0:
                # Golden P2P 4K HDR sweet spot (12-35 Mbps): crisp 4K without stuttering
                br_points = 12.0
            elif 35.0 < br <= 48.0:
                br_points = 8.0
            elif br > 48.0:
                # 60-95 GB mega-Remux: high risk of P2P buffering on <100Mbps swarms
                br_points = 2.0
            elif br >= 7.0:
                br_points = 7.0
            elif br >= 4.0:
                br_points = 3.0
            else:
                br_points = -4.0
        elif tags.resolution == "1080p":
            if br >= 8.0:
                br_points = 8.0
            elif br >= 4.0:
                br_points = 5.0
            elif br >= 2.0:
                br_points = 2.0
            else:
                br_points = -3.0
    breakdown["source_bitrate"] = src_points + br_points

    # 4. Audio Codec (strongly prefer Direct Play native codecs over FFmpeg Audio Remux)
    audio_points = {
        "eac3_atmos": 22.0,
        "eac3": 21.0,
        "ac3": 17.0,
        "aac": 12.0,
        "truehd": 5.0,
        "dts_hd_ma": 5.0,
        "dts": 3.0,
        "flac": 2.0,
        "opus": 2.0,
    }.get(tags.audio_codec, 6.0)
    breakdown["audio"] = audio_points

    # 5. Video Codec
    vcodec_points = {"hevc": 8.0, "h264": 6.0, "vp9": 3.0}.get(tags.video_codec, 2.0)
    breakdown["video_codec"] = vcodec_points

    # 6. Seeders / Swarm Health
    s = candidate.seeders
    if s >= 100:
        seed_points = 28.0
    elif s >= 50:
        seed_points = 24.0
    elif s >= 25:
        seed_points = 20.0
    elif s >= 10:
        seed_points = 15.0
    elif s >= 5:
        seed_points = 10.0
    elif s >= 2:
        seed_points = 5.0
    elif s == 1:
        seed_points = 1.0
    else:
        seed_points = 0.0
    breakdown["seeders"] = seed_points

    # 7. P2P Practicality & Language Penalties
    penalties = 0.0
    if br > 50.0:
        penalties -= 10.0 if s >= 100 else 18.0
    elif br > 40.0 and s < 50:
        penalties -= 10.0

    # Penalize foreign-dubbed & MULTi packs where Track #0 is often non-English
    # (forcing MPEG-TS remux instead of clean Direct Play MKV)
    full_text = f"{candidate.title} {candidate.raw_description}"
    if _RE_CYRILLIC.search(full_text):
        penalties -= 18.0 if _RE_ENG.search(full_text) else 28.0
    elif _RE_FOREIGN_DUB.search(full_text):
        penalties -= 14.0
    elif _RE_MULTI_LANG.search(candidate.title):
        penalties -= 8.0

    if penalties != 0.0:
        breakdown["penalties"] = penalties

    total = round(sum(breakdown.values()), 2)
    return ScoredCandidate(
        candidate=candidate,
        tags=tags,
        score=total,
        blocked=False,
        breakdown=breakdown,
    )


def rank_candidates(
    candidates: List[TorrentCandidate],
    runtime_minutes: float = 120.0,
    require_seeders: bool = True,
    include_blocked: bool = False,
) -> List[ScoredCandidate]:
    """Score and rank candidates from highest to lowest quality."""
    scored = [
        score_candidate(c, runtime_minutes=runtime_minutes, require_seeders=require_seeders)
        for c in candidates
    ]
    valid = [s for s in scored if not s.blocked]
    blocked = [s for s in scored if s.blocked]

    valid.sort(key=lambda item: (item.score, item.candidate.seeders), reverse=True)
    if include_blocked:
        return valid + blocked
    return valid
