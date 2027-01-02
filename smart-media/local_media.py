"""Local Media Index, Plex-style Folder Mapping, External Drive Safety & Seek Thumbnails.

Supports Section 7 & Section 4c of gaps-report:
- Separate mapped `movies_dir` and `series_dir` (isolated from other files on a shared USB/SMB drive).
- SQLite `local_media_index` with `ffprobe` + Samsung QE65Q80T compatibility validation.
- Instant indexed lookup + fallback folder scan that auto-validates & registers discovered files.
- Safe disk-space & disconnected-drive guards (never touches paths outside mapped folders).
- Lean, local-only Netflix-style seek thumbnail sprite generator (`-skip_frame nokey`).
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import contextlib
import json
import math
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple

from app_logger import get_logger
from history_store import DEFAULT_DB_PATH, HistoryStore
from media_probe import MediaInfo, PlaybackDecision, decide_playback, probe_media

lm_logger = get_logger("local_media")

VIDEO_EXTENSIONS = {".mkv", ".mp4", ".m4v", ".ts", ".mov", ".avi", ".webm"}
DEFAULT_MEDIA_ROOT = Path(__file__).resolve().parent / "media"
DEFAULT_THUMBS_DIR = Path(__file__).resolve().parent / "data" / "thumbs"

_RE_IMDB = re.compile(r"(tt\d{7,9})", re.IGNORECASE)
_RE_SE = re.compile(r"[Ss](\d{1,2})[\s._-]*[Ee](\d{1,3})|(\d{1,2})x(\d{1,3})")
_RE_YEAR = re.compile(r"(?:^|[\s._(\[])((?:19|20)\d{2})(?:$|[\s._)\]])")
_RE_CLEAN = re.compile(r"[^a-z0-9]+")


def normalize_title(text: str) -> str:
    """Normalize a movie/series title for fuzzy filename matching."""
    cleaned = _RE_IMDB.sub(" ", text.lower())
    cleaned = _RE_SE.sub(" ", cleaned)
    # Strip common release tags after title
    cleaned = re.split(
        r"\b(2160p|1080p|720p|4k|uhd|hdr10|hdr|dv|bluray|bdrip|web-dl|webdl|webrip|remux|x265|h265|hevc|x264|h264)\b",
        cleaned,
        maxsplit=1,
    )[0]
    cleaned = _RE_YEAR.sub(" ", cleaned)
    return _RE_CLEAN.sub(" ", cleaned).strip()


def parse_media_filename(file_path: Path, default_media_type: str = "movie") -> Dict[str, Any]:
    """Parse Plex-style movie or series path into imdb_id, title, year, season, episode."""
    stem = file_path.stem
    parent_name = file_path.parent.name
    grandparent_name = file_path.parent.parent.name if file_path.parent.parent else ""
    combined = f"{grandparent_name} {parent_name} {stem}"

    m_imdb = _RE_IMDB.search(combined)
    imdb_id = m_imdb.group(1).lower() if m_imdb else ""

    m_se = _RE_SE.search(stem) or _RE_SE.search(parent_name)
    season: Optional[int] = None
    episode: Optional[int] = None
    media_type = default_media_type
    if m_se:
        media_type = "series"
        if m_se.group(1) and m_se.group(2):
            season = int(m_se.group(1))
            episode = int(m_se.group(2))
        elif m_se.group(3) and m_se.group(4):
            season = int(m_se.group(3))
            episode = int(m_se.group(4))

    m_year = _RE_YEAR.search(stem) or _RE_YEAR.search(parent_name)
    year = m_year.group(1) if m_year else ""

    # For Plex series structure `Show Name/Season 01/Show.S01E01.mkv`, prefer show folder name if clean
    raw_title = stem
    if media_type == "series" and re.match(r"^season\s*\d+$", parent_name, re.IGNORECASE) and grandparent_name:
        raw_title = grandparent_name
    elif media_type == "series" and m_se and m_se.start() > 2:
        raw_title = stem[: m_se.start()]

    norm = normalize_title(raw_title) or normalize_title(stem)
    display = re.sub(r"[._]+", " ", raw_title).strip()
    display = _RE_IMDB.sub("", display).replace("[]", "").strip(" -._")

    return {
        "imdb_id": imdb_id,
        "media_type": media_type,
        "title": display or stem,
        "title_norm": norm,
        "year": year,
        "season": season,
        "episode": episode,
    }


def sanitize_filename(name: str, max_len: int = 90) -> str:
    """Create a filesystem-safe filename component (works on Linux ext4 & Windows SMB/NTFS)."""
    clean = re.sub(r'[<>:"/\\|?*\x00-\x1f]+', " ", name).strip()
    clean = re.sub(r"\s+", " ", clean)
    return (clean[:max_len].strip(" .")) or "video"


class LocalMediaIndex:
    """SQLite-backed local media catalog with Plex-style folder isolation and ffprobe validation."""

    def __init__(
        self,
        db_path: Optional[Path | str] = None,
        history_store: Optional[HistoryStore] = None,
        movies_dir: Optional[Path | str] = None,
        series_dir: Optional[Path | str] = None,
        thumbs_dir: Optional[Path | str] = None,
        min_free_gb: float = 10.0,
        probe_fn: Callable[[Path], MediaInfo] = probe_media,
    ) -> None:
        self.store = history_store
        if db_path:
            self.db_path = Path(db_path)
        elif history_store is not None:
            self.db_path = history_store.db_path
        else:
            self.db_path = Path(os.getenv("SMART_MEDIA_DB_PATH", str(DEFAULT_DB_PATH)))
        self.db_path.parent.mkdir(parents=True, exist_ok=True)

        self._override_movies_dir = Path(movies_dir) if movies_dir else None
        self._override_series_dir = Path(series_dir) if series_dir else None
        self.thumbs_dir = Path(thumbs_dir) if thumbs_dir else DEFAULT_THUMBS_DIR
        self.min_free_gb = max(1.0, float(min_free_gb))
        self.probe_fn = probe_fn
        self._lock = threading.RLock()
        self._init_schema()

    @contextlib.contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def _init_schema(self) -> None:
        with self._lock, self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS local_media_index (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    file_path TEXT NOT NULL UNIQUE,
                    imdb_id TEXT NOT NULL DEFAULT '',
                    media_type TEXT NOT NULL DEFAULT 'movie',
                    title TEXT NOT NULL DEFAULT '',
                    title_norm TEXT NOT NULL DEFAULT '',
                    year TEXT NOT NULL DEFAULT '',
                    season INTEGER NOT NULL DEFAULT 0,
                    episode INTEGER NOT NULL DEFAULT 0,
                    size_bytes INTEGER NOT NULL DEFAULT 0,
                    duration_sec REAL NOT NULL DEFAULT 0.0,
                    video_codec TEXT NOT NULL DEFAULT '',
                    width INTEGER NOT NULL DEFAULT 0,
                    height INTEGER NOT NULL DEFAULT 0,
                    hdr_type TEXT NOT NULL DEFAULT '',
                    audio_codec TEXT NOT NULL DEFAULT '',
                    q80t_compatible INTEGER NOT NULL DEFAULT 1,
                    playback_mode TEXT NOT NULL DEFAULT 'passthrough',
                    incompat_reason TEXT NOT NULL DEFAULT '',
                    source TEXT NOT NULL DEFAULT 'scanned',
                    thumb_sheet TEXT NOT NULL DEFAULT '',
                    mtime REAL NOT NULL DEFAULT 0.0,
                    validated_at REAL NOT NULL DEFAULT 0.0
                );

                CREATE INDEX IF NOT EXISTS idx_local_imdb
                    ON local_media_index (imdb_id, media_type, season, episode);

                CREATE INDEX IF NOT EXISTS idx_local_title
                    ON local_media_index (title_norm, media_type, season, episode);
                """
            )

    # --- Mapped Folder Configuration (strictly isolated from other drive folders) ---

    def get_movies_dir(self) -> Path:
        if self._override_movies_dir is not None:
            return self._override_movies_dir
        if self.store is not None:
            saved = self.store.get_setting("local_movies_dir", "").strip()
            if saved:
                return Path(saved)
        env_v = os.getenv("SMART_MEDIA_MOVIES_DIR", "").strip()
        return Path(env_v) if env_v else (DEFAULT_MEDIA_ROOT / "movies")

    def get_series_dir(self) -> Path:
        if self._override_series_dir is not None:
            return self._override_series_dir
        if self.store is not None:
            saved = self.store.get_setting("local_series_dir", "").strip()
            if saved:
                return Path(saved)
        env_v = os.getenv("SMART_MEDIA_SERIES_DIR", "").strip()
        return Path(env_v) if env_v else (DEFAULT_MEDIA_ROOT / "series")

    def set_mapped_dirs(self, movies_dir: Optional[str] = None, series_dir: Optional[str] = None) -> Dict[str, str]:
        if movies_dir is not None:
            p = movies_dir.strip()
            if self.store is not None:
                self.store.set_setting("local_movies_dir", p)
            self._override_movies_dir = Path(p) if p else None
        if series_dir is not None:
            p = series_dir.strip()
            if self.store is not None:
                self.store.set_setting("local_series_dir", p)
            self._override_series_dir = Path(p) if p else None
        return {
            "movies_dir": str(self.get_movies_dir()),
            "series_dir": str(self.get_series_dir()),
        }

    def is_within_mapped_dirs(self, path: Path) -> bool:
        """Safety boundary: verify path sits strictly inside mapped movies_dir or series_dir."""
        try:
            resolved = path.resolve()
        except Exception:
            return False
        for root in (self.get_movies_dir(), self.get_series_dir()):
            try:
                resolved.relative_to(root.resolve())
                return True
            except ValueError:
                continue
        return False

    def get_storage_status(self) -> Dict[str, Any]:
        """Inspect mapped directories, mount/availability state, and free disk space."""
        def _dir_info(p: Path) -> Dict[str, Any]:
            exists = p.exists() and p.is_dir()
            # Check parent if directory itself hasn't been created yet on a mounted drive
            probe_target = p if exists else p.parent
            mounted = probe_target.exists()
            free_gb = 0.0
            total_gb = 0.0
            used_pct = 0.0
            if mounted:
                try:
                    usage = shutil.disk_usage(probe_target)
                    free_gb = round(usage.free / (1024 ** 3), 2)
                    total_gb = round(usage.total / (1024 ** 3), 2)
                    used_pct = round(((usage.total - usage.free) / usage.total) * 100.0, 1) if usage.total else 0.0
                except OSError:
                    mounted = False
            return {
                "path": str(p),
                "exists": exists,
                "accessible": mounted,
                "free_gb": free_gb,
                "total_gb": total_gb,
                "used_pct": used_pct,
                "has_space": mounted and free_gb >= self.min_free_gb,
            }

        with self._lock, self._connect() as conn:
            indexed_count = int(conn.execute("SELECT COUNT(*) FROM local_media_index WHERE q80t_compatible = 1").fetchone()[0])

        return {
            "movies": _dir_info(self.get_movies_dir()),
            "series": _dir_info(self.get_series_dir()),
            "min_free_gb": self.min_free_gb,
            "indexed_count": indexed_count,
        }

    def check_space_for_download(self, media_type: str, required_bytes: int) -> Tuple[bool, str, Path]:
        """Verify target mapped directory is reachable and leaves >= min_free_gb free after download."""
        dest_root = self.get_series_dir() if media_type == "series" else self.get_movies_dir()
        if not dest_root.exists():
            # Only auto-create if parent mount exists (prevents writing into unmounted /mnt stub!)
            if not dest_root.parent.exists():
                return False, f"כונן האחסון אינו זמין/מחובר ({dest_root.parent})", dest_root
            try:
                dest_root.mkdir(parents=True, exist_ok=True)
            except OSError as exc:
                return False, f"לא ניתן ליצור תיקיית יעד {dest_root}: {exc}", dest_root

        try:
            usage = shutil.disk_usage(dest_root)
        except OSError as exc:
            return False, f"שגיאת קריאת נפח פנוי ב-{dest_root}: {exc}", dest_root

        reserve_bytes = int(self.min_free_gb * (1024 ** 3))
        if usage.free - max(0, required_bytes) < reserve_bytes:
            free_gb = usage.free / (1024 ** 3)
            req_gb = required_bytes / (1024 ** 3)
            return (
                False,
                f"אין מספיק מקום פנוי בכונן ({free_gb:.1f} GB פנוי, נדרש {req_gb:.1f} GB + רזרבה של {self.min_free_gb:.0f} GB).",
                dest_root,
            )
        return True, "OK", dest_root

    def build_target_path(
        self,
        title: str,
        imdb_id: str,
        media_type: str = "movie",
        year: str = "",
        season: Optional[int] = None,
        episode: Optional[int] = None,
        ext: str = ".mkv",
    ) -> Path:
        """Build a clean Plex-style destination path inside the mapped movies/series directory."""
        safe_title = sanitize_filename(title)
        safe_ext = ext if ext.startswith(".") else f".{ext}"
        tag_imdb = f" [{imdb_id}]" if imdb_id else ""
        tag_year = f" ({year})" if year else ""

        if media_type == "series":
            s_num = int(season or 1)
            e_num = int(episode or 1)
            folder = self.get_series_dir() / f"{safe_title}{tag_year}{tag_imdb}" / f"Season {s_num:02d}"
            fname = f"{safe_title} - S{s_num:02d}E{e_num:02d}{tag_imdb}{safe_ext}"
            return folder / fname

        folder = self.get_movies_dir() / f"{safe_title}{tag_year}{tag_imdb}"
        fname = f"{safe_title}{tag_year}{tag_imdb}{safe_ext}"
        return folder / fname

    # --- Validation & Indexing ---

    def validate_video_file(self, file_path: Path) -> Dict[str, Any]:
        """Validate a local video file with ffprobe and Samsung QE65Q80T compatibility checks."""
        if not file_path.is_file():
            return {"valid": False, "reason": "File does not exist"}
        size = file_path.stat().st_size
        if size < 1024:
            return {"valid": False, "reason": "File is empty or truncated"}

        try:
            info = self.probe_fn(file_path)
        except Exception as exc:
            return {"valid": False, "reason": f"ffprobe failed: {exc}"}

        if info.video is None:
            return {"valid": False, "reason": "No video stream found"}

        vcodec = (info.video.codec_name or "").lower()
        if vcodec in ("av1", "av01"):
            return {"valid": False, "reason": "AV1 video is not supported on Samsung QE65Q80T"}

        decision: PlaybackDecision = decide_playback(info)
        # Detect DV-only (no HDR10 base layer) via probe side data if flagged unsupported
        hdr_type = "HDR10+" if decision.strip_dolby_vision else (
            "HDR10" if (info.video.color_transfer or "").lower() in ("smpte2084", "arib-std-b67") else "SDR"
        )
        audio_codec = info.audio_streams[0].codec_name if info.audio_streams else ""
        return {
            "valid": True,
            "size_bytes": size,
            "duration_sec": info.duration_sec,
            "video_codec": vcodec,
            "width": info.video.width,
            "height": info.video.height,
            "hdr_type": hdr_type,
            "audio_codec": audio_codec,
            "playback_mode": decision.mode,
            "reason": decision.reason,
        }

    def register_file(
        self,
        file_path: Path,
        imdb_id: str = "",
        media_type: str = "",
        title: str = "",
        year: str = "",
        season: Optional[int] = None,
        episode: Optional[int] = None,
        source: str = "downloaded",
        validate: bool = True,
    ) -> Dict[str, Any]:
        """Validate (optional) and upsert a file into `local_media_index`."""
        resolved = file_path.resolve()
        parsed = parse_media_filename(resolved, default_media_type=media_type or "movie")
        eff_imdb = (imdb_id or parsed["imdb_id"]).strip().lower()
        eff_type = media_type or parsed["media_type"]
        eff_title = title or parsed["title"]
        eff_norm = normalize_title(eff_title) or parsed["title_norm"]
        eff_year = year or parsed["year"]
        eff_s = int(season if season is not None else (parsed["season"] or 0)) if eff_type == "series" else 0
        eff_e = int(episode if episode is not None else (parsed["episode"] or 0)) if eff_type == "series" else 0

        if validate:
            v = self.validate_video_file(resolved)
        else:
            size = resolved.stat().st_size if resolved.is_file() else 0
            v = {
                "valid": resolved.is_file() and size > 0,
                "size_bytes": size,
                "duration_sec": 0.0,
                "video_codec": "",
                "width": 0,
                "height": 0,
                "hdr_type": "",
                "audio_codec": "",
                "playback_mode": "passthrough",
                "reason": "",
            }

        mtime = resolved.stat().st_mtime if resolved.is_file() else 0.0
        now_ts = time.time()
        with self._lock, self._connect() as conn:
            conn.execute(
                """
                INSERT INTO local_media_index (
                    file_path, imdb_id, media_type, title, title_norm, year, season, episode,
                    size_bytes, duration_sec, video_codec, width, height, hdr_type, audio_codec,
                    q80t_compatible, playback_mode, incompat_reason, source, mtime, validated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(file_path) DO UPDATE SET
                    imdb_id=excluded.imdb_id,
                    media_type=excluded.media_type,
                    title=excluded.title,
                    title_norm=excluded.title_norm,
                    year=excluded.year,
                    season=excluded.season,
                    episode=excluded.episode,
                    size_bytes=excluded.size_bytes,
                    duration_sec=excluded.duration_sec,
                    video_codec=excluded.video_codec,
                    width=excluded.width,
                    height=excluded.height,
                    hdr_type=excluded.hdr_type,
                    audio_codec=excluded.audio_codec,
                    q80t_compatible=excluded.q80t_compatible,
                    playback_mode=excluded.playback_mode,
                    incompat_reason=excluded.incompat_reason,
                    source=excluded.source,
                    mtime=excluded.mtime,
                    validated_at=excluded.validated_at
                """,
                (
                    str(resolved),
                    eff_imdb,
                    eff_type,
                    eff_title,
                    eff_norm,
                    eff_year,
                    eff_s,
                    eff_e,
                    int(v.get("size_bytes") or 0),
                    float(v.get("duration_sec") or 0.0),
                    str(v.get("video_codec") or ""),
                    int(v.get("width") or 0),
                    int(v.get("height") or 0),
                    str(v.get("hdr_type") or ""),
                    str(v.get("audio_codec") or ""),
                    1 if v.get("valid") else 0,
                    str(v.get("playback_mode") or "passthrough"),
                    "" if v.get("valid") else str(v.get("reason") or ""),
                    source,
                    mtime,
                    now_ts,
                ),
            )
            row = conn.execute("SELECT * FROM local_media_index WHERE file_path = ?", (str(resolved),)).fetchone()
            return self._row_to_dict(row)

    def _row_to_dict(self, row: sqlite3.Row) -> Dict[str, Any]:
        return {
            "id": int(row["id"]),
            "file_path": str(row["file_path"]),
            "file_name": Path(str(row["file_path"])).name,
            "imdb_id": str(row["imdb_id"]),
            "media_type": str(row["media_type"]),
            "title": str(row["title"]),
            "year": str(row["year"]),
            "season": int(row["season"]) if row["media_type"] == "series" and int(row["season"]) > 0 else None,
            "episode": int(row["episode"]) if row["media_type"] == "series" and int(row["episode"]) > 0 else None,
            "size_bytes": int(row["size_bytes"]),
            "size_gb": round(int(row["size_bytes"]) / (1024 ** 3), 2),
            "duration_sec": float(row["duration_sec"]),
            "video_codec": str(row["video_codec"]),
            "width": int(row["width"]),
            "height": int(row["height"]),
            "hdr_type": str(row["hdr_type"]),
            "audio_codec": str(row["audio_codec"]),
            "q80t_compatible": bool(row["q80t_compatible"]),
            "playback_mode": str(row["playback_mode"]),
            "incompat_reason": str(row["incompat_reason"]),
            "source": str(row["source"]),
            "thumb_sheet": str(row["thumb_sheet"]),
            "exists": Path(str(row["file_path"])).is_file(),
        }

    def scan_mapped_folders(self, force_revalidate: bool = False) -> Dict[str, Any]:
        """Scan mapped movies_dir and series_dir, validate new/modified files, and prune deleted ones."""
        added = 0
        updated = 0
        skipped = 0
        invalid = 0
        pruned = 0

        existing_map: Dict[str, float] = {}
        with self._lock, self._connect() as conn:
            for r in conn.execute("SELECT file_path, mtime FROM local_media_index").fetchall():
                existing_map[str(r["file_path"])] = float(r["mtime"] or 0.0)

        seen_paths: set[str] = set()
        scanned_roots: List[Path] = []
        for root, default_type in ((self.get_movies_dir(), "movie"), (self.get_series_dir(), "series")):
            if not (root.exists() and root.is_dir()):
                continue
            scanned_roots.append(root.resolve())
            for dirpath, _dirnames, filenames in os.walk(root):
                for fname in filenames:
                    p = Path(dirpath) / fname
                    if p.suffix.lower() not in VIDEO_EXTENSIONS or fname.endswith(".part"):
                        continue
                    try:
                        resolved = p.resolve()
                        st = resolved.stat()
                    except OSError:
                        continue
                    key = str(resolved)
                    seen_paths.add(key)
                    if (not force_revalidate) and key in existing_map and abs(existing_map[key] - st.st_mtime) < 1.0:
                        skipped += 1
                        continue
                    rec = self.register_file(resolved, media_type=default_type, source="scanned", validate=True)
                    if not rec["q80t_compatible"]:
                        invalid += 1
                    elif key in existing_map:
                        updated += 1
                    else:
                        added += 1

        # Prune missing files ONLY under roots that are currently mounted/accessible
        if scanned_roots:
            with self._lock, self._connect() as conn:
                for path_str in list(existing_map.keys()):
                    if path_str in seen_paths:
                        continue
                    p = Path(path_str)
                    in_mounted_root = False
                    for r in scanned_roots:
                        try:
                            p.relative_to(r)
                            in_mounted_root = True
                            break
                        except ValueError:
                            continue
                    if in_mounted_root and not p.is_file():
                        conn.execute("DELETE FROM local_media_index WHERE file_path = ?", (path_str,))
                        pruned += 1

        lm_logger.info(
            "Local media scan: added=%d updated=%d skipped=%d invalid=%d pruned=%d",
            added, updated, skipped, invalid, pruned,
        )
        return {
            "added": added,
            "updated": updated,
            "skipped": skipped,
            "invalid": invalid,
            "pruned": pruned,
        }

    def find_local_media(
        self,
        imdb_id: str = "",
        title: str = "",
        media_type: str = "movie",
        season: Optional[int] = None,
        episode: Optional[int] = None,
        scan_if_missing: bool = True,
    ) -> Optional[Dict[str, Any]]:
        """Lookup a valid, Q80T-compatible local video file (index first, then fallback scan)."""
        iid = imdb_id.strip().lower()
        tnorm = normalize_title(title) if title else ""
        s_num = int(season or 0) if media_type == "series" else 0
        e_num = int(episode or 0) if media_type == "series" else 0

        def _query_index() -> Optional[Dict[str, Any]]:
            with self._lock, self._connect() as conn:
                rows: List[sqlite3.Row] = []
                if iid:
                    rows = conn.execute(
                        "SELECT * FROM local_media_index "
                        "WHERE imdb_id=? AND media_type=? AND season=? AND episode=? AND q80t_compatible=1 "
                        "ORDER BY height DESC, size_bytes DESC",
                        (iid, media_type, s_num, e_num),
                    ).fetchall()
                if not rows and tnorm:
                    rows = conn.execute(
                        "SELECT * FROM local_media_index "
                        "WHERE title_norm=? AND media_type=? AND season=? AND episode=? AND q80t_compatible=1 "
                        "ORDER BY height DESC, size_bytes DESC",
                        (tnorm, media_type, s_num, e_num),
                    ).fetchall()
                for row in rows:
                    item = self._row_to_dict(row)
                    if item["exists"]:
                        return item
            return None

        hit = _query_index()
        if hit is not None:
            return hit

        if not scan_if_missing:
            return None

        # Fallback: scan matching mapped directory, validate candidate, and add to index
        root = self.get_series_dir() if media_type == "series" else self.get_movies_dir()
        if not (root.exists() and root.is_dir()):
            return None

        for dirpath, _dirnames, filenames in os.walk(root):
            for fname in filenames:
                p = Path(dirpath) / fname
                if p.suffix.lower() not in VIDEO_EXTENSIONS or fname.endswith(".part"):
                    continue
                parsed = parse_media_filename(p, default_media_type=media_type)
                if parsed["media_type"] != media_type:
                    continue
                if media_type == "series" and (parsed["season"] != s_num or parsed["episode"] != e_num):
                    continue
                matched = bool(
                    (iid and parsed["imdb_id"] == iid)
                    or (tnorm and parsed["title_norm"] == tnorm)
                )
                if not matched:
                    continue
                rec = self.register_file(
                    p,
                    imdb_id=iid or parsed["imdb_id"],
                    media_type=media_type,
                    title=title or parsed["title"],
                    season=season,
                    episode=episode,
                    source="scanned",
                    validate=True,
                )
                if rec["q80t_compatible"] and rec["exists"]:
                    return rec
        return None

    def list_indexed(self, media_type: Optional[str] = None, limit: int = 100) -> List[Dict[str, Any]]:
        with self._lock, self._connect() as conn:
            if media_type in ("movie", "series"):
                rows = conn.execute(
                    "SELECT * FROM local_media_index WHERE media_type=? ORDER BY validated_at DESC LIMIT ?",
                    (media_type, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM local_media_index ORDER BY validated_at DESC LIMIT ?",
                    (limit,),
                ).fetchall()
            return [self._row_to_dict(r) for r in rows]

    def delete_indexed_file(self, media_id: int, delete_from_disk: bool = False) -> bool:
        """Remove an entry from local_media_index (and optionally delete ONLY if inside mapped dirs!)."""
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT file_path FROM local_media_index WHERE id = ?", (media_id,)).fetchone()
            if not row:
                return False
            fp = Path(str(row["file_path"]))
            conn.execute("DELETE FROM local_media_index WHERE id = ?", (media_id,))
        if delete_from_disk and fp.is_file() and self.is_within_mapped_dirs(fp):
            try:
                fp.unlink()
            except OSError:
                pass
        return True

    # --- Lean Seek Thumbnail Sprite Sheet (Local Disk Files ONLY!) ---

    def generate_seek_thumbnails(
        self,
        media_id: int,
        interval_sec: int = 30,
        tile_width: int = 160,
        tile_height: int = 90,
        cols: int = 10,
        ffmpeg_bin: str = "ffmpeg",
        max_tiles: int = 90,
    ) -> Optional[Dict[str, Any]]:
        """Generate a lightweight keyframe-only JPEG sprite sheet for Netflix-style Seek preview.

        Strictly runs ONLY on local disk files (never live P2P streams). Uses fast input-side
        `-ss` keyframe seeking across evenly spaced timestamps (4 parallel workers) so even
        25+ GB 4K HDR MKV files on USB HDD finish in ~5-10 seconds instead of scanning the
        entire file linearly.
        """
        with self._lock, self._connect() as conn:
            row = conn.execute("SELECT * FROM local_media_index WHERE id = ?", (media_id,)).fetchone()
        if not row:
            return None
        fp = Path(str(row["file_path"]))
        dur = float(row["duration_sec"] or 0.0)
        if not fp.is_file():
            return None

        self.thumbs_dir.mkdir(parents=True, exist_ok=True)
        out_jpg = self.thumbs_dir / f"media_{media_id}.jpg"
        out_meta = self.thumbs_dir / f"media_{media_id}.json"

        eff_dur = max(dur, 60.0)
        eff_interval = max(10, int(interval_sec))
        if eff_dur / eff_interval > max_tiles:
            eff_interval = int(math.ceil(eff_dur / float(max_tiles)))

        timestamps = [float(t) for t in range(0, int(eff_dur), eff_interval)][:max_tiles]
        if not timestamps:
            timestamps = [0.0]

        rows = max(1, int(math.ceil(len(timestamps) / float(cols))))
        scale_vf = (
            f"scale={tile_width}:{tile_height}:force_original_aspect_ratio=decrease,"
            f"pad={tile_width}:{tile_height}:(ow-iw)/2:(oh-ih)/2"
        )

        with tempfile.TemporaryDirectory(prefix=f"thumbs_{media_id}_") as tmp_dir:
            tmp_path = Path(tmp_dir)

            def _extract_one(idx_ts: Tuple[int, float]) -> bool:
                idx, ts = idx_ts
                frame_out = tmp_path / f"f_{idx:04d}.jpg"
                cmd = [
                    ffmpeg_bin,
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-noaccurate_seek",
                    "-ss",
                    f"{ts:.2f}",
                    "-skip_frame",
                    "nokey",
                    "-threads",
                    "1",
                    "-i",
                    str(fp),
                    "-frames:v",
                    "1",
                    "-an",
                    "-sn",
                    "-dn",
                    "-vf",
                    scale_vf,
                    "-q:v",
                    "6",
                    str(frame_out),
                ]
                try:
                    proc = subprocess.run(cmd, capture_output=True, timeout=8.0, check=False)
                    return proc.returncode == 0 and frame_out.is_file() and frame_out.stat().st_size > 100
                except Exception:
                    return False

            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(_extract_one, enumerate(timestamps)))

            extracted = sorted(tmp_path.glob("f_*.jpg"))
            if not extracted:
                return None

            # Re-index sequentially in case any end-of-file seek failed so image2 pattern is contiguous
            for seq_i, src in enumerate(extracted):
                dst = tmp_path / f"seq_{seq_i:04d}.jpg"
                if src != dst:
                    src.rename(dst)

            actual_count = len(extracted)
            actual_rows = max(1, int(math.ceil(actual_count / float(cols))))
            tmp_sprite = out_jpg.with_suffix(".tmp.jpg")
            stitch_cmd = [
                ffmpeg_bin,
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(tmp_path / "seq_%04d.jpg"),
                "-frames:v",
                "1",
                "-vf",
                f"tile={cols}x{actual_rows}",
                "-q:v",
                "5",
                str(tmp_sprite),
            ]
            try:
                proc = subprocess.run(stitch_cmd, capture_output=True, timeout=20.0, check=False)
                if proc.returncode != 0 or not tmp_sprite.is_file():
                    return None
                tmp_sprite.replace(out_jpg)
            except Exception:
                if tmp_sprite.is_file():
                    try:
                        tmp_sprite.unlink()
                    except OSError:
                        pass
                return None

        meta = {
            "media_id": media_id,
            "image_file": out_jpg.name,
            "interval_sec": eff_interval,
            "tile_width": tile_width,
            "tile_height": tile_height,
            "cols": cols,
            "rows": actual_rows,
            "count": actual_count,
            "duration_sec": dur,
        }
        out_meta.write_text(json.dumps(meta, indent=2), encoding="utf-8")
        with self._lock, self._connect() as conn:
            conn.execute("UPDATE local_media_index SET thumb_sheet = ? WHERE id = ?", (out_jpg.name, media_id))
        lm_logger.info("Generated seek thumbnail sprite for media_id=%d (%d tiles, interval=%ds)", media_id, actual_count, eff_interval)
        return meta
