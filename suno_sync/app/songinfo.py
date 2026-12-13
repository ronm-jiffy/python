"""Song info sidecar (`<song>.json`) used by both players.

Schema (version 1):
{
  "version": 1, "suno_id": str, "title": str, "artist": str, "album": str,
  "created_at": ISO str, "tags": str, "model": str, "duration": float|null,
  "lyrics": str,                      # plain lyrics
  "timing": "aligned" | "none",       # "aligned" -> lines carry real timestamps
  "lines": [ {"t": float, "e": float, "text": str, "section": bool,
              "words": [{"t": float, "e": float, "w": str}]} ],
  "files": {"mp3": name, "cover": name, "lyrics": name},
  "drive": {"mp3": id, "cover": id, "info": id},   # filled after upload
  "static_link": str
}
Players estimate timing themselves when "timing" is "none".
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from mutagen.id3 import ID3, ID3NoHeaderError
from mutagen.mp3 import MP3

SECTION_RE = re.compile(r"^\s*[\[(].*[\])]\s*$")


def normalize_aligned(data: dict[str, Any] | None) -> list[dict[str, Any]]:
    """Turn Suno's aligned_words into lines with word timings."""
    if not data:
        return []
    words = data.get("aligned_words") or []
    lines: list[dict[str, Any]] = []
    cur: dict[str, Any] = {"words": []}

    def flush():
        nonlocal cur
        text = "".join(w["w"] for w in cur["words"]).strip()
        if text:
            timed = [w for w in cur["words"] if w["w"].strip()]
            lines.append(
                {
                    "t": round(timed[0]["t"], 3),
                    "e": round(timed[-1]["e"], 3),
                    "text": re.sub(r"\s+", " ", text),
                    "section": bool(SECTION_RE.match(text)),
                    "words": timed,
                }
            )
        cur = {"words": []}

    for item in words:
        raw = item.get("word") or ""
        t = float(item.get("start_s") or 0)
        e = float(item.get("end_s") or t)
        parts = raw.split("\n")
        for i, part in enumerate(parts):
            if i > 0:
                flush()
            if part:
                # Keep Suno's own separators: a token ends with a space only at the end of a word.
                # Hebrew/vowelled lyrics are timed per syllable ("חֲ", "נוּ", "כָּ", "ה "), so adding
                # a space to every token would split words apart.
                cur["words"].append({"t": round(t, 3), "e": round(e, 3), "w": part})
    flush()
    return lines


def to_lrc(info: dict[str, Any]) -> str:
    out = [f"[ti:{info.get('title', '')}]", f"[ar:{info.get('artist', '')}]"]
    for ln in info.get("lines") or []:
        if ln.get("section"):
            continue
        t = float(ln["t"])
        out.append(f"[{int(t // 60):02d}:{t % 60:05.2f}]{ln['text']}")
    return "\n".join(out) + "\n"


def write(path: Path, info: dict[str, Any]) -> None:
    path.write_text(json.dumps(info, ensure_ascii=False, indent=1), encoding="utf-8")


def read(path: Path) -> dict[str, Any] | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def from_id3(mp3: Path) -> dict[str, Any]:
    """Best-effort info for an mp3 without a sidecar (reads the tags we wrote)."""
    try:
        tags = ID3(mp3)
    except ID3NoHeaderError:
        tags = ID3()

    def text(key: str) -> str:
        f = tags.get(key)
        return str(f.text[0]) if f and f.text else ""

    uslt = tags.getall("USLT")
    comm = tags.getall("COMM")
    suno_id = ""
    for f in tags.getall("TXXX"):
        if f.desc == "SUNO_ID" and f.text:
            suno_id = str(f.text[0])
    try:
        duration = round(MP3(mp3).info.length, 2)
    except Exception:
        duration = None
    date = text("TDRC")
    return {
        "version": 1,
        "suno_id": suno_id,
        "title": text("TIT2") or mp3.stem,
        "artist": text("TPE1"),
        "album": text("TALB"),
        "created_at": date.replace(" ", "T") if date else "",
        "tags": str(comm[0].text[0]) if comm and comm[0].text else text("TCON"),
        "model": "",
        "duration": duration,
        "lyrics": str(uslt[0].text) if uslt else "",
        "timing": "none",
        "lines": [],
        "files": {"mp3": mp3.name},
        "drive": {},
        "static_link": "",
    }


def cover_from_id3(mp3: Path) -> bytes | None:
    try:
        pics = ID3(mp3).getall("APIC")
    except Exception:
        return None
    return pics[0].data if pics else None
