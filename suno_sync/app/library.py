"""Index of the downloaded songs on disk (for the Docker player)."""
from __future__ import annotations

import hashlib
import threading
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import songinfo


@dataclass
class Song:
    id: str
    mp3: Path
    cover: Path | None
    info: dict[str, Any] = field(default_factory=dict)

    @property
    def title(self) -> str:
        return self.info.get("title") or self.mp3.stem

    @property
    def created_at(self) -> str:
        return self.info.get("created_at") or ""

    def public_dict(self) -> dict[str, Any]:
        """What the player page is allowed to see (no paths, no Drive ids)."""
        keys = ("title", "artist", "album", "created_at", "tags", "model", "duration", "lyrics", "timing", "lines")
        d = {k: self.info.get(k) for k in keys}
        d["suno_id"] = self.info.get("suno_id") or ""
        return d


class Library:
    def __init__(self, root: Path):
        self.root = root
        self._lock = threading.Lock()
        self._cache: dict[Path, tuple[float, float, Song]] = {}

    def _song_id(self, mp3: Path, info: dict[str, Any]) -> str:
        if info.get("suno_id"):
            return info["suno_id"]
        return hashlib.sha1(mp3.relative_to(self.root).as_posix().encode()).hexdigest()[:16]

    def _load(self, mp3: Path) -> Song:
        side = mp3.with_suffix(".json")
        st_mp3 = mp3.stat().st_mtime
        st_side = side.stat().st_mtime if side.is_file() else 0.0
        hit = self._cache.get(mp3)
        if hit and hit[0] == st_mp3 and hit[1] == st_side:
            return hit[2]
        info = songinfo.read(side) if st_side else None
        if not info:
            info = songinfo.from_id3(mp3)
        jpg = mp3.with_suffix(".jpg")
        song = Song(id=self._song_id(mp3, info), mp3=mp3, cover=jpg if jpg.is_file() else None, info=info)
        self._cache[mp3] = (st_mp3, st_side, song)
        return song

    def songs(self) -> list[Song]:
        if not self.root.is_dir():
            return []
        with self._lock:
            found = [self._load(p) for p in self.root.rglob("*.mp3")]
            live = {s.mp3 for s in found}
            for p in list(self._cache):
                if p not in live:
                    del self._cache[p]
        return sorted(found, key=lambda s: s.created_at, reverse=True)

    def get(self, song_id: str) -> Song | None:
        for s in self.songs():
            if s.id == song_id:
                return s
        return None
