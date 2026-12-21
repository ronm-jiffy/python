"""Entry point.

    python -m app run          # loop forever, sync every INTERVAL_MINUTES (default for Docker)
    python -m app sync [--song NAME]   # one sync pass (or just one song), then exit
    python -m app check        # verify Suno login and list the newest songs
    python -m app dump-feed    # save raw feed JSON to /data/feed_page0.json (for debugging API changes)
    python -m app baseline     # mark all existing songs as synced -> only future songs get downloaded
    python -m app backfill     # add info json / live lyrics / Drive links to songs downloaded earlier
    python -m app drive-layout # move songs already on Drive into the current GDRIVE_LAYOUT
    python -m app phone-page   # rebuild web/songs.html (password-locked list of all songs + share buttons)
    python -m app import [--dry-run] [folder]   # tag + upload mp3s you downloaded from Suno before (default data/import)
    python -m app play [words] [--random|--all] [--list]   # play songs from your Suno library (stream only, nothing saved)
    python -m app serve        # web player + admin page for share links (port WEB_PORT)
    python -m app auth-drive [--manual]   # one-time Google Drive authorisation
"""
from __future__ import annotations

import argparse
import json
import logging
import signal
import sys
import time

from .config import Config

log = logging.getLogger("suno-sync")
_stop = False


def _handle_stop(signum, _frame):
    global _stop
    _stop = True
    log.info("Signal %s received, stopping after current step...", signum)


def cmd_check(cfg: Config) -> int:
    from .suno_client import SunoClient

    c = SunoClient(cfg)
    items = c.feed_page(0)
    print(f"Login OK (user: {c.user_display_name or '?'}). Page 0 has {len(items)} clips:\n")
    from .suno_client import Clip

    for d in items[:20]:
        clip = Clip.from_api(d)
        flag = "FINAL  " if clip.is_final else "PREVIEW"
        lock = "unlocked" if clip.download_unlocked else "LOCKED  "
        print(f"  [{flag}] [{lock}] {clip.created_at[:16]}  {clip.title[:50]:<50}  status={clip.status}  id={clip.id}")
    return 0


def cmd_dump(cfg: Config) -> int:
    from .suno_client import SunoClient

    c = SunoClient(cfg)
    data = c.get_json(cfg.suno_feed_path.format(page=0))
    out = cfg.data_dir / "feed_page0.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"Wrote {out}")
    return 0


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="suno-sync")
    sub = p.add_subparsers(dest="cmd")
    sub.add_parser("run")
    sy = sub.add_parser("sync")
    sy.add_argument("--song", help="sync only the first song whose title matches (full process, even if already synced)")
    sub.add_parser("check")
    sub.add_parser("dump-feed")
    sub.add_parser("baseline")
    sub.add_parser("backfill")
    sub.add_parser("drive-layout", help="move songs already on Drive into the current GDRIVE_LAYOUT")
    sub.add_parser("phone-page", help="rebuild web/songs.html, the password-locked 'My songs' page")
    im = sub.add_parser("import", help="import mp3s you already downloaded from Suno (default folder: data/import)")
    im.add_argument("folder", nargs="?", help="folder with the mp3 files (default: <DATA_DIR>/import)")
    im.add_argument("--dry-run", action="store_true", help="only show how files match, change nothing")
    pl = sub.add_parser("play", help="play songs from your Suno library on this machine (stream only, nothing saved)")
    pl.add_argument("query", nargs="*", help="words from the title (default: newest song)")
    g = pl.add_mutually_exclusive_group()
    g.add_argument("--random", action="store_true", help="all matching songs, shuffled")
    g.add_argument("--all", action="store_true", help="all matching songs, newest first")
    pl.add_argument("--list", action="store_true", help="only list matching songs")
    bg = pl.add_mutually_exclusive_group()
    bg.add_argument("--browser", dest="browser", action="store_true", default=None, help="force playback via Suno's web player in Chromium")
    bg.add_argument("--no-browser", dest="browser", action="store_false", help="disable automatic browser fallback")
    sub.add_parser("serve")
    a = sub.add_parser("auth-drive")
    a.add_argument("--manual", action="store_true", help="paste-the-redirect-URL flow for headless servers")
    args = p.parse_args(argv)
    cmd = args.cmd or "run"

    cfg = Config()
    logging.basicConfig(
        level=getattr(logging, cfg.log_level, logging.INFO),
        format="%(asctime)s %(levelname)-7s %(name)s: %(message)s",
    )
    logging.getLogger("googleapiclient.discovery_cache").setLevel(logging.ERROR)

    if cmd == "auth-drive":
        from .gdrive import authorize

        authorize(cfg, manual=args.manual)
        return 0
    if cmd == "check":
        return cmd_check(cfg)
    if cmd == "dump-feed":
        return cmd_dump(cfg)

    if cmd == "serve":
        from .web import serve

        serve(cfg)
        return 0

    from .sync import Syncer

    if cmd == "backfill":
        s = Syncer(cfg)
        try:
            s.backfill()
        finally:
            s.close()
        return 0

    if cmd == "play":
        from . import player

        mode = "random" if args.random else "all" if (args.all or args.list) else "newest"
        if args.query and mode == "newest":
            mode = "first"
        return player.run(cfg, " ".join(args.query), mode, list_only=args.list, browser=args.browser)

    if cmd == "phone-page":
        from .phone_page import build

        print(f"Wrote {build(cfg)}")
        return 0

    if cmd == "drive-layout":
        s = Syncer(cfg)
        try:
            s.reorganize_drive()
        finally:
            s.close()
        return 0

    if cmd == "import":
        from pathlib import Path

        s = Syncer(cfg, use_drive=not args.dry_run)
        try:
            s.import_folder(Path(args.folder) if args.folder else cfg.data_dir / "import", dry_run=args.dry_run)
        finally:
            s.close()
        return 0

    if cmd == "baseline":
        s = Syncer(cfg, use_drive=False)
        s.baseline()
        s.close()
        return 0
    if cmd == "sync":
        s = Syncer(cfg)
        try:
            if args.song:
                return s.sync_song(args.song)
            return 1 if s.run_once() else 0
        finally:
            s.close()

    # cmd == "run": loop
    signal.signal(signal.SIGTERM, _handle_stop)
    signal.signal(signal.SIGINT, _handle_stop)
    log.info("Running every %d minutes", cfg.interval_minutes)
    while not _stop:
        try:
            s = Syncer(cfg)
            try:
                s.run_once()
            finally:
                s.close()
        except Exception:
            log.exception("Sync pass failed")
        deadline = time.time() + cfg.interval_minutes * 60
        while not _stop and time.time() < deadline:
            time.sleep(5)
    return 0


if __name__ == "__main__":
    sys.exit(main())
