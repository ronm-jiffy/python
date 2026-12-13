"""Write ID3v2.3 tags (title, artist, date, lyrics, cover art) into an MP3."""
from __future__ import annotations

import io
import logging
from pathlib import Path

from mutagen.id3 import (
    APIC,
    COMM,
    ID3,
    TALB,
    TCON,
    TDRC,
    TENC,
    TIT2,
    TPE1,
    TPE2,
    TXXX,
    USLT,
    WOAS,
    ID3NoHeaderError,
)
from PIL import Image

log = logging.getLogger(__name__)


def to_jpeg(image_bytes: bytes, max_size: int = 1400) -> bytes:
    """Normalise cover to a reasonably sized JPEG (best compatibility with players)."""
    try:
        img = Image.open(io.BytesIO(image_bytes))
        img = img.convert("RGB")
        img.thumbnail((max_size, max_size))
        out = io.BytesIO()
        img.save(out, format="JPEG", quality=92)
        return out.getvalue()
    except Exception as e:  # keep original bytes if Pillow can't read it
        log.warning("Could not convert cover to JPEG: %s", e)
        return image_bytes


def tag_mp3(
    path: Path,
    *,
    title: str,
    artist: str,
    album: str,
    date: str,  # YYYY-MM-DD or full ISO
    lyrics: str,
    cover_jpeg: bytes | None,
    genre: str = "",
    comment: str = "",
    suno_id: str = "",
    source_url: str = "",
) -> None:
    try:
        tags = ID3(path)
    except ID3NoHeaderError:
        tags = ID3()

    # Drop anything Suno may have embedded so ours are authoritative.
    for key in ("TIT2", "TPE1", "TPE2", "TALB", "TDRC", "TCON", "USLT", "APIC", "COMM"):
        tags.delall(key)

    tags.add(TIT2(encoding=3, text=title))
    tags.add(TPE1(encoding=3, text=artist))
    tags.add(TPE2(encoding=3, text=artist))
    if album:
        tags.add(TALB(encoding=3, text=album))
    if date:
        tags.add(TDRC(encoding=3, text=date))
    if genre:
        tags.add(TCON(encoding=3, text=genre))
    if lyrics:
        tags.add(USLT(encoding=3, lang="eng", desc="", text=lyrics))
    if comment:
        tags.add(COMM(encoding=3, lang="eng", desc="", text=comment))
    if cover_jpeg:
        tags.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="Cover", data=cover_jpeg))
    if suno_id:
        tags.add(TXXX(encoding=3, desc="SUNO_ID", text=suno_id))
    if source_url:
        tags.add(WOAS(url=source_url))
    tags.add(TENC(encoding=3, text="Suno"))

    # v2.3 is what Windows Explorer / most car stereos read reliably.
    tags.save(path, v2_version=3)
