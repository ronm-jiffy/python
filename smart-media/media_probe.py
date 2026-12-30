"""Media stream inspection via ffprobe and Samsung QE65Q80T compatibility analysis."""

from __future__ import annotations

import json
import re
import subprocess
from dataclasses import dataclass, field
from pathlib import Path
from typing import List, Optional


# Samsung QE65Q80T (Tizen 5.5) native DLNA audio codec compatibility
SUPPORTED_AUDIO_CODECS = frozenset({"eac3", "ac3", "aac", "mp3", "mp2"})
REMUX_REQUIRED_AUDIO_CODECS = frozenset({"dts", "truehd", "mlp", "pcm_s16le", "pcm_s24le", "pcm_bluray", "flac", "opus", "vorbis"})
SUPPORTED_VIDEO_CODECS = frozenset({"hevc", "h265", "h264", "avc", "vp9", "mpeg2video"})

_RE_NON_MAIN_AUDIO = re.compile(
    r"\b(?:commentary|director|narrated|narration|audio[\s._-]*description|descriptive|"
    r"visually[\s._-]*impaired|\bad\b|blind|isolated[\s._-]*score|cast[\s._-]*&?[\s._-]*crew)\b",
    re.IGNORECASE,
)


@dataclass
class AudioStreamInfo:
    index: int
    codec_name: str
    channels: int = 2
    channel_layout: str = ""
    language: str = ""
    title: str = ""
    bit_rate: Optional[int] = None
    is_default: bool = False
    is_commentary: bool = False


@dataclass
class VideoStreamInfo:
    index: int
    codec_name: str
    width: int = 0
    height: int = 0
    pix_fmt: str = ""
    color_transfer: str = ""
    color_primaries: str = ""
    has_dolby_vision: bool = False
    has_hdr10: bool = False


@dataclass
class MediaInfo:
    path: str
    format_name: str
    duration_sec: float
    size_bytes: int
    video: Optional[VideoStreamInfo] = None
    audio_streams: List[AudioStreamInfo] = field(default_factory=list)


@dataclass
class PlaybackDecision:
    mode: str  # "passthrough" or "audio_remux"
    reason: str
    selected_audio_index: Optional[int] = None
    source_audio_codec: Optional[str] = None
    target_audio_codec: Optional[str] = None
    target_audio_bitrate: str = "640k"
    target_audio_channels: int = 6
    dolby_vision_warning: bool = False
    strip_dolby_vision: bool = False
    copy_audio: bool = False


def parse_ffprobe_output(payload: dict, path: str = "") -> MediaInfo:
    """Parse raw ffprobe JSON dict into a structured MediaInfo object."""
    fmt = payload.get("format", {}) or {}
    duration = float(fmt.get("duration") or 0.0)
    size_bytes = int(fmt.get("size") or 0)
    format_name = str(fmt.get("format_name") or "")

    video: Optional[VideoStreamInfo] = None
    audio_streams: List[AudioStreamInfo] = []

    for stream in payload.get("streams", []) or []:
        codec_type = stream.get("codec_type")
        codec_name = str(stream.get("codec_name") or "").lower()
        idx = int(stream.get("index", 0))
        tags = stream.get("tags", {}) or {}

        if codec_type == "video" and video is None:
            side_data = stream.get("side_data_list", []) or []
            side_types = " ".join(str(sd.get("side_data_type", "")).lower() for sd in side_data)
            color_transfer = str(stream.get("color_transfer") or "").lower()
            color_primaries = str(stream.get("color_primaries") or "").lower()
            has_dv = "dovi" in side_types or "dolby vision" in side_types
            has_hdr10 = color_transfer in ("smpte2084", "arib-std-b67") or "mastering display" in side_types
            video = VideoStreamInfo(
                index=idx,
                codec_name=codec_name,
                width=int(stream.get("width") or 0),
                height=int(stream.get("height") or 0),
                pix_fmt=str(stream.get("pix_fmt") or ""),
                color_transfer=color_transfer,
                color_primaries=color_primaries,
                has_dolby_vision=has_dv,
                has_hdr10=has_hdr10,
            )
        elif codec_type == "audio":
            br = stream.get("bit_rate")
            disp = stream.get("disposition", {}) or {}
            title = str(tags.get("title") or "")
            is_commentary = bool(
                disp.get("comment")
                or disp.get("visual_impaired")
                or disp.get("descriptions")
                or _RE_NON_MAIN_AUDIO.search(title)
            )
            audio_streams.append(
                AudioStreamInfo(
                    index=idx,
                    codec_name=codec_name,
                    channels=int(stream.get("channels") or 2),
                    channel_layout=str(stream.get("channel_layout") or ""),
                    language=str(tags.get("language") or "").lower(),
                    title=title,
                    bit_rate=int(br) if br and str(br).isdigit() else None,
                    is_default=bool(disp.get("default")),
                    is_commentary=is_commentary,
                )
            )

    return MediaInfo(
        path=path or str(fmt.get("filename") or ""),
        format_name=format_name,
        duration_sec=duration,
        size_bytes=size_bytes,
        video=video,
        audio_streams=audio_streams,
    )


def probe_media(
    media_path: str | Path,
    ffprobe_bin: str = "ffprobe",
    timeout: float = 12.0,
) -> MediaInfo:
    """Run ffprobe on a local file or URL and return structured MediaInfo."""
    target = str(media_path)
    cmd = [ffprobe_bin, "-v", "quiet"]
    if target.startswith(("http://", "https://")):
        # Fast probe + strict socket timeout for HTTP/TorrServer streams
        cmd.extend(["-rw_timeout", "8000000", "-analyzeduration", "2000000", "-probesize", "2000000"])
    cmd.extend(
        [
            "-print_format",
            "json",
            "-show_format",
            "-show_streams",
            target,
        ]
    )
    proc = subprocess.run(cmd, capture_output=True, text=True, check=True, timeout=timeout)
    data = json.loads(proc.stdout)
    return parse_ffprobe_output(data, path=target)


def decide_playback(
    info: MediaInfo,
    preferred_audio_index: Optional[int] = None,
    preferred_languages: tuple[str, ...] = ("eng", "en", "english"),
) -> PlaybackDecision:
    """Decide whether to Direct Play (passthrough) or Audio-Only Remux to E-AC3.

    Prefers English audio tracks when language metadata is present, and never
    performs video transcoding (strict spec rule).
    """
    dv_warning = bool(info.video and info.video.has_dolby_vision and not info.video.has_hdr10)

    if not info.audio_streams:
        return PlaybackDecision(
            mode="passthrough",
            reason="No audio streams detected; direct passthrough.",
            dolby_vision_warning=dv_warning,
        )

    selected: Optional[AudioStreamInfo] = None
    if preferred_audio_index is not None:
        for stream in info.audio_streams:
            if stream.index == preferred_audio_index:
                selected = stream
                break

    if selected is None:
        # 1. Exclude commentary / audio-description / visually-impaired tracks
        main_streams = [s for s in info.audio_streams if not s.is_commentary]
        pool = main_streams or list(info.audio_streams)

        # 2. Prefer English main tracks if language metadata is present
        eng_streams = [
            s for s in pool
            if s.language.lower() in preferred_languages
        ]
        if eng_streams:
            pool = eng_streams

        # 3. Never downgrade surround (5.1/7.1) to 2.0 just to avoid audio remux;
        #    only prefer a native codec if it preserves surround (>= min(max_ch, 6))
        max_ch = max(s.channels for s in pool)
        min_acceptable_ch = min(max_ch, 6)
        native_surround = [
            s for s in pool
            if s.codec_name.lower() in SUPPORTED_AUDIO_CODECS and s.channels >= min_acceptable_ch
        ]
        if native_surround:
            native_surround.sort(key=lambda s: (s.is_default, s.channels, -s.index), reverse=True)
            selected = native_surround[0]
        else:
            pool.sort(key=lambda s: (s.is_default, s.channels, -s.index), reverse=True)
            selected = pool[0]

    codec = selected.codec_name.lower()
    is_default_first_track = selected.index == info.audio_streams[0].index

    if codec in SUPPORTED_AUDIO_CODECS and is_default_first_track:
        return PlaybackDecision(
            mode="passthrough",
            reason=f"Audio codec '{codec}' is natively supported by Samsung QE65Q80T.",
            selected_audio_index=selected.index,
            source_audio_codec=codec,
            target_audio_codec=codec,
            dolby_vision_warning=dv_warning,
        )

    # Unsupported codec (DTS, TrueHD, PCM, FLAC, etc.) OR non-default preferred track
    # (e.g., English track is #2 behind foreign dub #1) -> Audio-Only Remux to E-AC3.
    # Always encode audio cleanly to E-AC3 in MPEG-TS (0.7% CPU on NUC) rather than
    # -c:a copy, which avoids Tizen 5.5 MPEG-TS AC3/EAC3 descriptor & seek crashes.
    target_channels = min(max(selected.channels, 2), 6)
    target_bitrate = "640k" if target_channels >= 6 else "384k"
    strip_dv = bool(
        info.video
        and info.video.has_dolby_vision
        and info.video.codec_name.lower() in ("hevc", "h265")
    )
    why = (
        f"Preferred audio track #{selected.index} ({selected.language or 'und'}/{codec}) is not track #0"
        if codec in SUPPORTED_AUDIO_CODECS
        else f"Audio codec '{codec}' is unsupported by QE65Q80T"
    )
    action_desc = f"remuxing audio only to E-AC3 ({target_bitrate}, {target_channels}ch) with -c:v copy"
    if strip_dv:
        action_desc += " + stripping DV RPU for Tizen HDR10+ compatibility"

    return PlaybackDecision(
        mode="audio_remux",
        reason=f"{why}; {action_desc}.",
        selected_audio_index=selected.index,
        source_audio_codec=codec,
        target_audio_codec="eac3",
        target_audio_bitrate=target_bitrate,
        target_audio_channels=target_channels,
        dolby_vision_warning=dv_warning,
        strip_dolby_vision=strip_dv,
        copy_audio=False,
    )
