"""Play your Suno songs on this machine's speakers, or record local songs silently to WAV.

Checks downloaded songs in DATA_DIR/songs first (fast, lossless decode from the local mp3),
and falls back to streaming from suno.com if no local match is found.
With browser=True (--browser), opens https://suno.com/song/<id> in Chromium via Playwright
to play directly through Suno's official web player on this machine's speakers.

Keys while playing (mpv / ffplay): q = next song, Ctrl+C = stop.
"""
from __future__ import annotations

import random
import re
import shutil
import subprocess
import sys
import time
import unicodedata
from pathlib import Path

from .config import Config
from .suno_client import Clip, SunoClient

WINDOWS_VLC = [Path(r"C:\Program Files\VideoLAN\VLC\vlc.exe"), Path(r"C:\Program Files (x86)\VideoLAN\VLC\vlc.exe")]

last_duration: float | None = None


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


def find_wav_recorder(output_wav: Path) -> list[str]:
    """Command prefix for mpv to decode audio silently straight to a WAV file."""
    if shutil.which("mpv"):
        return [
            "mpv",
            "--no-video",
            "--msg-level=all=error",
            "--no-resume-playback",
            "--no-config",
            "--ao=pcm",
            "--ao-pcm-waveheader=yes",
            f"--ao-pcm-file={output_wav}",
        ]
    raise SystemExit("mpv is required for WAV recording. Install it: sudo apt install mpv")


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


def _local_items(cfg: Config, query: str, mode: str) -> list[tuple[str, str, float | None, str]]:
    """Return [(title, created_at, duration, mp3_path), ...] from DATA_DIR/songs."""
    if query:
        p = Path(query)
        if p.is_file():
            return [(p.stem, "", None, str(p))]

    songs_dir = cfg.data_dir / "songs"
    if not songs_dir.is_dir():
        return []

    from .library import Library

    songs = Library(songs_dir).songs()
    if query:
        q = _key(query)
        songs = [s for s in songs if q in _key(s.title) or q in _key(s.mp3.stem)]
    if mode == "random":
        random.shuffle(songs)
    elif mode in ("newest", "first") and songs:
        songs = songs[:1]
    return [(s.title, s.created_at, s.info.get("duration"), str(s.mp3)) for s in songs]


def _parse_cookie_header(cookie_header: str) -> list[dict]:
    cookies = []
    for part in cookie_header.split(";"):
        part = part.strip()
        if "=" not in part:
            continue
        name, value = part.split("=", 1)
        name = name.strip()
        if not name:
            continue
        cookies.append(
            {
                "name": name,
                "value": value.strip(),
                "domain": ".suno.com",
                "path": "/",
                "secure": True,
            }
        )
    return cookies


def play_in_browser(cfg: Config, clips: list[Clip], *, headless: bool = True) -> int:
    """Play Suno clips on this machine's speakers via Suno's web player in Chromium."""
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        raise SystemExit(
            "Playwright is not installed. Run: pip install playwright && playwright install chromium"
        )

    cookie_header = cfg.load_cookie()
    cookies = _parse_cookie_header(cookie_header) if cookie_header else []
    total = len(clips)

    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            headless=headless,
            args=["--autoplay-policy=no-user-gesture-required"],
            ignore_default_args=["--mute-audio"],
        )
        context = browser.new_context(user_agent=cfg.user_agent)
        if cookies:
            context.add_cookies(cookies)
        page = context.new_page()

        try:
            for i, c in enumerate(clips, 1):
                url = f"https://suno.com/song/{c.id}"
                suffix = f"  [{i}/{total}]" if total > 1 else ""
                print(f"▶ [browser] {c.title}  ({_mmss(c.duration)}, {c.created_at[:10]}){suffix}  {url}")
                sys.stdout.flush()

                page.goto(url, wait_until="domcontentloaded", timeout=30_000)
                page.wait_for_timeout(3000)

                # Click the main Play button if audio did not start automatically
                for selector in (
                    "button[aria-label='Play']:has-text('Play')",
                    "button[aria-label='Play']",
                    "button[aria-label*='Play' i]",
                    "button:has-text('Play')",
                ):
                    btn = page.locator(selector).first
                    try:
                        if btn.is_visible(timeout=1500):
                            btn.click()
                            break
                    except Exception:
                        pass

                duration = float(c.duration or 180)
                deadline = time.time() + duration + 10.0
                started = False
                while time.time() < deadline:
                    state = page.evaluate(
                        """() => {
                            const audios = Array.from(document.querySelectorAll('audio'));
                            const active = audios.find(a => a.duration && a.duration > 1) || audios[0];
                            const hasPause = !!document.querySelector("button[aria-label='Pause'], button[aria-label*='Pause' i]");
                            return {
                                paused: active ? active.paused : !hasPause,
                                ended: active ? active.ended : false,
                                t: active ? active.currentTime : 0,
                                d: active ? (active.duration || 0) : 0,
                                hasPause,
                            };
                        }"""
                    )
                    if state:
                        if state["hasPause"] or (not state["paused"] and state["t"] > 0):
                            started = True
                        if started and (state["ended"] or (state["d"] > 1 and state["t"] >= state["d"] - 0.5)):
                            break
                    time.sleep(1.0)
        except KeyboardInterrupt:
            print("\nStopped.")
        finally:
            browser.close()
    return 0


def _needs_browser(clip: Clip) -> bool:
    """Return True if Suno serves this clip only as a web-player encoded stream."""
    media_urls = clip.raw.get("media_urls") or []
    if any(m.get("encoding") for m in media_urls if m.get("url")):
        return True
    if not clip.audio_url.startswith("http") or "forbidden" in clip.audio_url:
        return True
    return False


def run(
    cfg: Config,
    query: str = "",
    mode: str = "newest",
    list_only: bool = False,
    output_wav: str | Path | None = None,
    browser: bool | None = None,
) -> int:
    global last_duration
    last_duration = None

    if browser is True:
        if output_wav is not None:
            raise ValueError("browser playback does not support output_wav")
        clips = choose(list(SunoClient(cfg).iter_my_clips()), query, mode)
        if not clips:
            print(f"No song matches '{query}'." if query else "No playable songs found.")
            return 1
        last_duration = float(clips[0].duration) if clips[0].duration else None
        if list_only:
            for i, c in enumerate(clips, 1):
                print(f"{i:3}. {c.created_at[:10]}  {_mmss(c.duration):>5}  {c.title}")
            return 0
        return play_in_browser(cfg, clips)

    items = _local_items(cfg, query, mode)
    if not items:
        clips = choose(list(SunoClient(cfg).iter_my_clips()), query, mode)
        if not clips:
            print(f"No song matches '{query}'." if query else "No playable songs found.")
            return 1
        last_duration = float(clips[0].duration) if clips[0].duration else None
        if list_only:
            for i, c in enumerate(clips, 1):
                print(f"{i:3}. {c.created_at[:10]}  {_mmss(c.duration):>5}  {c.title}")
            return 0
        if browser is None and output_wav is None and any(_needs_browser(c) for c in clips):
            return play_in_browser(cfg, clips)
        items = [(c.title, c.created_at, c.duration, stream_url(c)) for c in clips]

    if not items:
        print(f"No song matches '{query}'." if query else "No playable songs found.")
        return 1
    last_duration = float(items[0][2]) if items[0][2] else None
    if list_only:
        for i, (title, created_at, duration, _src) in enumerate(items, 1):
            print(f"{i:3}. {created_at[:10]}  {_mmss(duration):>5}  {title}")
        return 0

    if output_wav is not None:
        out = Path(output_wav)
        out.parent.mkdir(parents=True, exist_ok=True)
        player = find_wav_recorder(out)
        title, created_at, duration, src = items[0]
        print(f"⏺ {title}  ({_mmss(duration)}, {created_at[:10]}) -> {out}")
        sys.stdout.flush()
        res = subprocess.run([*player, src], check=False)
        return res.returncode

    player = find_player()
    total = len(items)
    if total > 1:
        print(f"Playing {total} songs. q = next song, Ctrl+C = stop.")
    try:
        for i, (title, created_at, duration, src) in enumerate(items, 1):
            print(f"▶ {title}  ({_mmss(duration)}, {created_at[:10]})" + (f"  [{i}/{total}]" if total > 1 else ""))
            sys.stdout.flush()
            subprocess.run([*player, src], check=False)
    except KeyboardInterrupt:
        print("\nStopped.")
    return 0
