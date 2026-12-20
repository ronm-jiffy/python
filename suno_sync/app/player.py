"""Play your Suno songs on this machine's speakers - play only, nothing is saved.

Uses the same streaming link the suno.com web player uses (listed with each song in your
library, so it needs your Suno cookie to find them). The link goes straight to a local
player program (mpv, ffplay or VLC); no audio file is written. Locked songs play too,
exactly as they do on suno.com - to keep a song, unlock it on suno.com and run sync.

Keys while playing (mpv / ffplay): q = next song, Ctrl+C = stop.
"""
from __future__ import annotations

import random
import re
import shutil
import subprocess
import sys
import unicodedata
from pathlib import Path

from .config import Config
from .suno_client import Clip, SunoClient

WINDOWS_VLC = [Path(r"C:\Program Files\VideoLAN\VLC\vlc.exe"), Path(r"C:\Program Files (x86)\VideoLAN\VLC\vlc.exe")]


def _key(s: str) -> str:
    s = unicodedata.normalize("NFKD", s)
    s = "".join(ch for ch in s if not unicodedata.combining(ch))  # ignore Hebrew vowel marks / accents
    return re.sub(r"[\W_]+", "", s.lower())


def stream_url(clip: Clip) -> str:
    """The suno.com player's streaming link (not a download)."""
    for m in clip.raw.get("media_urls") or []:
        if m.get("url"):
            return m["url"]
    return clip.audio_url if clip.audio_url.startswith("http") and "forbidden" not in clip.audio_url else ""


def find_player() -> list[str]:
    """Command prefix for a player that streams a URL without saving it."""
    if shutil.which("mpv"):
        return ["mpv", "--no-video", "--really-quiet", "--term-osd-bar", "--no-resume-playback", "--no-config"]
    if shutil.which("ffplay"):
        return ["ffplay", "-nodisp", "-autoexit", "-loglevel", "error"]
    for name in ("cvlc", "vlc"):
        if shutil.which(name):
            return [name, "--intf", "dummy", "--play-and-exit", "--no-video"]
    for exe in WINDOWS_VLC:
        if exe.is_file():
            return [str(exe), "--intf", "dummy", "--play-and-exit", "--no-video"]
    raise SystemExit("No player found. Install one:  Linux: sudo apt install mpv   Windows: VLC (videolan.org)")


def _mmss(sec: float | None) -> str:
    sec = int(sec or 0)
    return f"{sec // 60}:{sec % 60:02d}"


def choose(clips: list[Clip], query: str, mode: str) -> list[Clip]:
    clips = [c for c in clips if c.is_final and not c.is_trashed and stream_url(c)]
    if query:
        q = _key(query)
        clips = [c for c in clips if q in _key(c.title)]
    if mode == "random":
        random.shuffle(clips)
    elif mode in ("newest", "first") and clips:
        clips = clips[:1]
    return clips  # mode "all": every match, newest first


def run(cfg: Config, query: str = "", mode: str = "newest", list_only: bool = False) -> int:
    clips = choose(list(SunoClient(cfg).iter_my_clips()), query, mode)
    if not clips:
        print(f"No song matches '{query}'." if query else "No playable songs found.")
        return 1
    if list_only:
        for i, c in enumerate(clips, 1):
            print(f"{i:3}. {c.created_at[:10]}  {_mmss(c.duration):>5}  {c.title}")
        return 0

    player = find_player()
    total = len(clips)
    if total > 1:
        print(f"Playing {total} songs. q = next song, Ctrl+C = stop.")
    try:
        for i, c in enumerate(clips, 1):
            print(f"▶ {c.title}  ({_mmss(c.duration)}, {c.created_at[:10]})" + (f"  [{i}/{total}]" if total > 1 else ""))
            sys.stdout.flush()
            subprocess.run([*player, stream_url(c)], check=False)
    except KeyboardInterrupt:
        print("\nStopped.")
    return 0
