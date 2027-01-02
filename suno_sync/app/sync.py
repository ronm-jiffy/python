"""Find new finished songs in your Suno creations, tag them and push to Google Drive."""
from __future__ import annotations

import logging
import re
import shutil
import tempfile
import time
import unicodedata
from datetime import datetime
from pathlib import Path

from .config import Config
from .state import State
from .suno_client import Clip, SunoClient
from . import songinfo
from .tagger import tag_mp3, to_jpeg

log = logging.getLogger(__name__)

_BAD_CHARS = re.compile(r'[<>:"/\\|?*\x00-\x1f]')


def safe_name(s: str, max_len: int = 80) -> str:
    s = _BAD_CHARS.sub("_", s).strip().rstrip(".")
    s = re.sub(r"\s+", " ", s)
    return (s[:max_len].rstrip() or "Untitled")


def parse_created(created_at: str) -> datetime | None:
    if not created_at:
        return None
    try:
        return datetime.fromisoformat(created_at.replace("Z", "+00:00"))
    except ValueError:
        return None


def lyrics_text(clip: Clip, artist: str, created: datetime | None) -> str:
    lines = [
        f"Title:   {clip.title}",
        f"Artist:  {artist}",
        f"Created: {created.strftime('%Y-%m-%d %H:%M') if created else clip.created_at}",
    ]
    if clip.tags:
        lines.append(f"Style:   {clip.tags}")
    if clip.model_name:
        lines.append(f"Model:   {clip.model_name}")
    lines.append(f"Suno:    https://suno.com/song/{clip.id}")
    if clip.description:
        lines.append(f"Prompt:  {clip.description}")
    lines += ["", "-" * 40, "", clip.lyrics or "(instrumental / no lyrics)", ""]
    return "\n".join(lines)


class Syncer:
    def __init__(self, cfg: Config, use_drive: bool = True):
        self.cfg = cfg
        self.suno = SunoClient(cfg)
        self.state = State(cfg.state_db)
        self.drive = None
        if cfg.gdrive_enabled and use_drive:
            from .gdrive import Drive  # imported lazily so local-only mode needs no Google setup

            self.drive = Drive(cfg)
        self.locked_skipped = 0
        self.since = None
        if cfg.sync_since:
            self.since = datetime.fromisoformat(cfg.sync_since)

    # ----------------------------------------------------------------- scan
    def iter_candidates(self):
        """Yield new, finished clips (newest first) that still need syncing."""
        known_streak = 0
        for clip in self.suno.iter_my_clips():
            if clip.is_trashed and not self.cfg.include_trashed:
                continue
            created = parse_created(clip.created_at)
            if self.since and created and created.replace(tzinfo=None) < self.since:
                log.info("Reached songs older than SYNC_SINCE (%s); stopping scan.", self.cfg.sync_since)
                return
            if self.state.is_synced(clip.id):
                known_streak += 1
                if self.cfg.stop_after_known and known_streak >= self.cfg.stop_after_known:
                    log.info("Hit %d already-synced songs in a row; stopping scan.", known_streak)
                    return
                continue
            known_streak = 0
            if not clip.is_final:
                log.info("Skipping '%s' (%s): still a preview / status=%s - will retry next run",
                         clip.title, clip.id, clip.status or "?")
                continue
            if not clip.download_unlocked:
                # Can't be downloaded; process() records it from the sound card instead.
                log.info("'%s' (%s): download locked in Suno - will record it", clip.title, clip.id)
                self.locked_skipped += 1
            yield clip

    # ----------------------------------------------------------------- run
    def run_once(self) -> int:
        log.info("Starting sync (already synced: %d)", self.state.count())
        done = failed = 0
        self.locked_skipped = 0
        for clip in self.iter_candidates():
            started = time.monotonic()
            try:
                self.process(clip)
                done += 1
                log.info("Done '%s' (%s) in %.1fs [%d synced, %d failed so far]",
                         clip.title, clip.id, time.monotonic() - started, done, failed)
            except Exception:
                failed += 1
                log.exception("Failed to sync '%s' (%s) after %.1fs", clip.title, clip.id, time.monotonic() - started)
        log.info("Sync finished: %d new, %d failed, %d of the new songs were download-locked (recorded instead)",
                 done, failed, self.locked_skipped)
        return failed

    def sync_song(self, name: str) -> int:
        """Run the full process for the first Suno song whose title matches `name` (even if already synced)."""
        from .player import _key

        want = _key(name)
        for clip in self.suno.iter_my_clips():
            if clip.is_trashed or not clip.is_final or want not in _key(clip.title):
                continue
            log.info("Single-song sync: '%s' [%s]%s", clip.title, clip.id,
                     "" if clip.download_unlocked else " (download locked - will record)")
            try:
                self.process(clip)
            except Exception:
                log.exception("Failed to sync '%s' (%s)", clip.title, clip.id)
                return 1
            log.info("Done '%s' (%s)", clip.title, clip.id)
            return 0
        log.error("No finished song matches '%s'", name)
        return 1

    def baseline(self) -> int:
        """Mark every existing creation as synced without downloading (so only future songs are 'new')."""
        n = 0
        for clip in self.suno.iter_my_clips():
            if not self.state.is_synced(clip.id) and clip.is_final:
                self.state.mark(clip.id, clip.title, clip.created_at, drive_file="(baseline)")
                n += 1
        log.info("Baseline: marked %d existing songs as already synced", n)
        return n

    def process(self, clip: Clip, source: Path | None = None) -> None:
        """Download (or, with `source`, take an existing local mp3), tag, and publish one song."""
        cfg = self.cfg
        created = parse_created(clip.created_at)
        date_str = created.strftime("%Y-%m-%d") if created else "unknown-date"
        artist = cfg.artist_name or clip.display_name or self.suno.user_display_name or "Unknown"
        base = f"{date_str} - {safe_name(clip.title)} ({clip.id[:8]})"
        log.info("Syncing '%s' [%s]", clip.title, clip.id)

        # Local destination (temp dir if we shouldn't keep a local copy)
        sub = self._subfolder(date_str, base)
        tmp_root = None
        if cfg.keep_local or not self.drive:
            out_dir = cfg.local_dir / sub if sub else cfg.local_dir
        else:
            tmp_root = Path(tempfile.mkdtemp(prefix="suno_"))
            out_dir = tmp_root
        out_dir.mkdir(parents=True, exist_ok=True)

        try:
            mp3 = out_dir / f"{base}.mp3"
            if source is not None:
                if source.resolve() != mp3.resolve():
                    shutil.copyfile(source, mp3)
            elif clip.download_unlocked:
                log.info("  [1/5] downloading '%s'", clip.title)
                mp3.write_bytes(self.suno.download(self.suno.download_url(clip)))
            else:
                from record_song import record_song_mp3  # needs ffmpeg + a sound card + Playwright

                log.info("  [1/5] '%s' is download-locked: playing + recording it via browser, then converting to mp3 "
                         "(Suno duration %ss)", clip.title, clip.duration)
                record_song_mp3(clip.title, mp3, clip.duration)
            log.info("  '%s' %s -> %s (%.1f MB)", clip.title,
                     "copied" if source is not None else "downloaded" if clip.download_unlocked else "recorded",
                     mp3, mp3.stat().st_size / 1e6)

            log.info("  [2/5] cover image + lyrics file")
            cover = None
            jpg = out_dir / f"{base}.jpg"
            if clip.image_url:
                try:
                    cover = to_jpeg(self.suno.download(clip.image_url))
                    jpg.write_bytes(cover)
                except Exception as e:
                    log.warning("  no cover image: %s", e)

            txt = out_dir / f"{base}.txt"
            txt.write_text(lyrics_text(clip, artist, created), encoding="utf-8")

            log.info("  [3/5] writing ID3 tags")
            tag_mp3(
                mp3,
                title=clip.title,
                artist=artist,
                album=cfg.album_name,
                date=created.strftime("%Y-%m-%dT%H:%M:%S") if created else "",
                lyrics=clip.lyrics,
                cover_jpeg=cover,
                genre=clip.tags.split(",")[0].strip() if clip.tags else "",
                comment=clip.tags,
                suno_id=clip.id,
                source_url=f"https://suno.com/song/{clip.id}",
            )

            info = {
                "version": 1,
                "suno_id": clip.id,
                "title": clip.title,
                "artist": artist,
                "album": cfg.album_name,
                "created_at": clip.created_at,
                "tags": clip.tags,
                "model": clip.model_name,
                "duration": clip.duration,
                "lyrics": clip.lyrics,
                "timing": "none",
                "lines": [],
                "files": {"mp3": mp3.name, "cover": jpg.name if cover else "", "lyrics": txt.name},
                "drive": {},
                "static_link": "",
            }
            log.info("  [4/5] fetching timed lyrics + info json")
            self._add_aligned_lyrics(info, out_dir, base)
            songinfo.write(out_dir / f"{base}.json", info)

            if self.drive:
                log.info("  [5/5] uploading to Google Drive")
                self.publish_to_drive(info, out_dir, base, sub)
            else:
                log.info("  [5/5] Google Drive disabled - kept local copy only")

            self.state.mark(clip.id, clip.title, clip.created_at, info["drive"].get("mp3", ""))
            if info.get("static_link"):
                log.info("  static share link: %s", info["static_link"])
        finally:
            if tmp_root:
                shutil.rmtree(tmp_root, ignore_errors=True)

    # ------------------------------------------------------- lyrics + drive
    def _add_aligned_lyrics(self, info: dict, out_dir: Path, base: str) -> None:
        if not info.get("suno_id") or not info.get("lyrics"):
            return
        lines = songinfo.normalize_aligned(self.suno.get_aligned_lyrics(info["suno_id"]))
        if lines:
            info["lines"] = lines
            info["timing"] = "aligned"
            lrc = out_dir / f"{base}.lrc"
            lrc.write_text(songinfo.to_lrc(info), encoding="utf-8")
            info["files"]["lrc"] = lrc.name

    def publish_to_drive(self, info: dict, out_dir: Path, base: str, sub: str) -> None:
        """Upload mp3/cover/lyrics/info json; optionally make them link-shareable."""
        cfg = self.cfg
        assert self.drive
        music_parent, extra_parent = self._drive_parents(sub)
        files = info["files"]
        date_str = (info.get("created_at") or "")[:10]
        desc = f"{info['title']} - {info['artist']} - {date_str}\nStyle: {info.get('tags', '')}"
        if info.get("suno_id"):
            desc += f"\nhttps://suno.com/song/{info['suno_id']}"

        drive = info.setdefault("drive", {})
        drive["mp3"] = self.drive.upload(out_dir / files["mp3"], music_parent, "audio/mpeg", desc)
        # .lrc sits next to the mp3 (same name), where music players look for timed lyrics.
        if files.get("lrc") and (out_dir / files["lrc"]).is_file():
            drive["lrc"] = self.drive.upload(out_dir / files["lrc"], music_parent, "text/plain")
        cover = files.get("cover")
        if cover and (out_dir / cover).is_file() and (cfg.upload_image_file or cfg.gdrive_link_sharing):
            drive["cover"] = self.drive.upload(out_dir / cover, extra_parent, "image/jpeg")
        if cfg.upload_lyrics_file and files.get("lyrics") and (out_dir / files["lyrics"]).is_file():
            drive["lyrics"] = self.drive.upload(out_dir / files["lyrics"], extra_parent, "text/plain")

        # Info json last, so it contains the Drive ids the static player needs.
        info_path = out_dir / f"{base}.json"
        songinfo.write(info_path, info)
        drive["info"] = self.drive.upload(info_path, extra_parent, "application/json")
        if cfg.gdrive_link_sharing:
            for key in ("mp3", "cover", "info"):
                if drive.get(key):
                    self.drive.share_anyone_with_link(drive[key])
            info["static_link"] = cfg.static_link(drive["info"])
        songinfo.write(info_path, info)  # local copy keeps ids + link (Drive copy doesn't need the link)

    # ---------------------------------------------------------------- import
    @staticmethod
    def _title_key(s: str) -> str:
        s = unicodedata.normalize("NFKD", s)
        s = "".join(ch for ch in s if not unicodedata.combining(ch))  # drop Hebrew vowel marks / accents
        return re.sub(r"[\W_]+", "", s.lower())

    def import_folder(self, folder: Path, dry_run: bool = False) -> int:
        """Import mp3s you downloaded from Suno earlier (e.g. before download limits).

        Each file is matched to one of your Suno songs by its file name (= title) and,
        when several versions share a title, by length (within 2 s). Matched files get
        the same treatment as synced songs: tags, cover, lyrics + live lyrics from Suno,
        Drive upload and share link. Nothing is downloaded from Suno except song details.
        """
        from mutagen.mp3 import MP3

        files = sorted(p for p in folder.glob("*") if p.is_file())
        if not files:
            log.info("No files in %s", folder)
            return 0
        clips = list(self.suno.iter_my_clips())
        by_title: dict[str, list[Clip]] = {}
        for c in clips:
            by_title.setdefault(self._title_key(c.title), []).append(c)

        done = 0
        for f in files:
            if f.suffix.lower() != ".mp3":
                log.info("Skip %s: not an mp3", f.name)
                continue
            try:
                length = MP3(f).info.length
            except Exception as e:
                log.warning("Skip %s: can't read mp3 (%s)", f.name, e)
                continue
            cands = by_title.get(self._title_key(f.stem), [])
            if len(cands) > 1:
                cands = [c for c in cands if c.duration and abs(c.duration - length) <= 2]
            if len(cands) != 1:
                log.warning("Skip %s (%.0fs): %s", f.name, length,
                            "no Suno song with this title" if not cands else f"{len(cands)} possible versions")
                continue
            clip = cands[0]
            if self.state.is_synced(clip.id):
                log.info("Skip %s: already synced as '%s' [%s]", f.name, clip.title, clip.id)
                continue
            log.info("Match %s (%.0fs) -> '%s' %s [%s]", f.name, length, clip.title, clip.created_at[:10], clip.id)
            if dry_run:
                continue
            try:
                self.process(clip, source=f)
                done += 1
            except Exception:
                log.exception("Failed to import %s", f.name)
        log.info("Import finished: %d imported%s", done, " (dry run - nothing written)" if dry_run else "")
        return done

    def _drive_parents(self, sub: str) -> tuple[str, str]:
        """(folder for the mp3, folder for cover/lyrics/info) on Drive."""
        assert self.drive
        root = self.drive.root_id
        if self.cfg.gdrive_layout == "music":
            if not getattr(self, "_extras_id", None):
                self._extras_id = self.drive.ensure_path(self.cfg.gdrive_extras_folder)
            return root, self._extras_id
        parent = root
        for part in Path(sub).parts if sub else ():
            parent = self.drive.ensure_folder(part, parent)
        return parent, parent

    def reorganize_drive(self) -> int:
        """Move already-uploaded songs into the current GDRIVE_LAYOUT (ids and share links stay the same)."""
        assert self.drive
        root = self.cfg.local_dir
        moved = 0
        old_folders: set[str] = set()
        for info_path in sorted(root.rglob("*.json")):
            info = songinfo.read(info_path)
            if not info or not info.get("drive", {}).get("mp3"):
                continue
            sub = info_path.parent.relative_to(root).as_posix()
            music_parent, extra_parent = self._drive_parents("" if sub == "." else sub)
            drive, files = info["drive"], info.get("files", {})
            for key in ("lyrics", "lrc"):  # older uploads didn't record these ids
                if not drive.get(key) and files.get(key):
                    ids = self.drive.find_any(files[key])
                    if len(ids) == 1:
                        drive[key] = ids[0]
            for key, fid in drive.items():
                if not fid:
                    continue
                left = self.drive.move(fid, music_parent if key in ("mp3", "lrc") else extra_parent)
                old_folders.update(left)
                moved += bool(left)
            songinfo.write(info_path, info)
            log.info("Arranged '%s' (%s layout)", info.get("title"), self.cfg.gdrive_layout)
        # Trash folders the app emptied (and their emptied parents), never the folders in use.
        keep = {"root"}  # walking up from the folders in use also reaches My Drive itself
        for start in (self.drive.root_id, self._drive_parents("")[1]):
            f = start
            while f and f not in keep:
                keep.add(f)
                f = self.drive.parent_of(f)
        todo = list(old_folders)
        while todo:
            f = todo.pop()
            if f in keep or not self.drive.is_empty(f):
                continue
            parent = self.drive.parent_of(f)
            name = self.drive.svc.files().get(fileId=f, fields="name").execute().get("name", f)
            self.drive.trash(f)
            keep.add(f)
            log.info("Removed empty Drive folder '%s' (in Drive's trash)", name)
            if parent:
                todo.append(parent)
        log.info("Drive reorganised: %d files moved", moved)
        return moved

    def backfill(self) -> int:
        """Upgrade already-downloaded songs: info json, timed lyrics, Drive publish."""
        root = self.cfg.local_dir
        n = 0
        for mp3 in sorted(root.rglob("*.mp3")):
            out_dir, base = mp3.parent, mp3.stem
            info_path = out_dir / f"{base}.json"
            info = songinfo.read(info_path) or songinfo.from_id3(mp3)
            try:
                jpg = out_dir / f"{base}.jpg"
                if not jpg.is_file():
                    data = songinfo.cover_from_id3(mp3)
                    if data:
                        jpg.write_bytes(data)
                if jpg.is_file():
                    info["files"]["cover"] = jpg.name
                if info.get("timing") != "aligned":
                    self._add_aligned_lyrics(info, out_dir, base)
                songinfo.write(info_path, info)
                if self.drive and (self.cfg.gdrive_link_sharing or not info.get("drive", {}).get("info")):
                    sub = out_dir.relative_to(root).as_posix()
                    self.publish_to_drive(info, out_dir, base, "" if sub == "." else sub)
                n += 1
                log.info("Backfilled %s (%s)%s", info["title"], info.get("timing"),
                         f" -> {info['static_link']}" if info.get("static_link") else "")
            except Exception:
                log.exception("Backfill failed for %s", mp3.name)
        log.info("Backfill done: %d songs", n)
        return n

    def _subfolder(self, date_str: str, base: str) -> str:
        layout = self.cfg.folder_layout
        if layout == "month":
            return date_str[:7]
        if layout == "song":
            return f"{date_str[:7]}/{base}"
        return ""

    def close(self) -> None:
        self.state.close()
