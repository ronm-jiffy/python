"""Private "My songs" phone page for GitHub Pages.

Builds web/songs.html: a list of every synced song (cover, date, length, style) with
Share / Copy / Open buttons for its static player link. GitHub Pages is public, so the
song list inside the page is encrypted (AES-256-GCM, key = PBKDF2-SHA256 of
PHONE_PAGE_PASSWORD, or ADMIN_PASSWORD if that is empty); the browser decrypts it
after you type the password. Anyone else only sees a password box.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import io
import json
import logging
import os
from datetime import date
from pathlib import Path

from .config import Config

log = logging.getLogger(__name__)

APP_DIR = Path(__file__).resolve().parent
TEMPLATE = APP_DIR / "templates" / "phone_page.html"
OUTPUT = APP_DIR.parent / "web" / "songs.html"
ITERATIONS = 310_000


def _cover_data_uri(jpg: Path) -> str:
    if not jpg.is_file():
        return ""
    from PIL import Image

    im = Image.open(jpg).convert("RGB")
    im.thumbnail((240, 240))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=78)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def collect(cfg: Config) -> list[dict]:
    songs = []
    for info_path in cfg.local_dir.rglob("*.json"):
        try:
            d = json.loads(info_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not d.get("static_link"):
            continue
        tags = [t.strip() for t in (d.get("tags") or "").replace(";", ",").replace("\n", ",").split(",") if t.strip()]
        songs.append(
            {
                "t": d.get("title") or info_path.stem,
                "d": (d.get("created_at") or "")[:10],
                "s": round(d.get("duration") or 0),
                "g": tags[0] if tags else "",
                "u": d["static_link"],
                "i": _cover_data_uri(info_path.with_suffix(".jpg")),
            }
        )
    songs.sort(key=lambda s: s["d"], reverse=True)
    return songs


def _salt(cfg: Config) -> bytes:
    """Kept between builds, so 'Remember on this device' survives page updates."""
    p = cfg.data_dir / "phone_page_salt.bin"
    if p.is_file() and len(p.read_bytes()) == 16:
        return p.read_bytes()
    salt = os.urandom(16)
    p.write_bytes(salt)
    return salt


def build(cfg: Config, output: Path = OUTPUT) -> Path:
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM

    password = os.getenv("PHONE_PAGE_PASSWORD") or cfg.admin_password
    if not password:
        raise SystemExit("Set PHONE_PAGE_PASSWORD (or ADMIN_PASSWORD) in .env first.")
    songs = collect(cfg)
    plain = json.dumps(songs, ensure_ascii=False).encode("utf-8")
    salt = _salt(cfg)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, ITERATIONS, dklen=32)
    # Fingerprint of (password, song list, page template): unchanged -> keep the file as is,
    # so update_phone_page.bat doesn't push a new commit when nothing changed.
    template = TEMPLATE.read_text(encoding="utf-8")
    fp = hmac.new(key, plain + template.encode("utf-8"), hashlib.sha256).hexdigest()[:24]
    if output.is_file() and f'"fp": "{fp}"' in output.read_text(encoding="utf-8"):
        log.info("Phone page unchanged (%d songs)", len(songs))
        return output
    iv = os.urandom(12)
    ct = AESGCM(key).encrypt(iv, plain, None)
    b = lambda x: base64.b64encode(x).decode()  # noqa: E731
    box = {"salt": b(salt), "iter": ITERATIONS, "iv": b(iv), "ct": b(ct), "fp": fp, "updated": date.today().isoformat()}
    html = template.replace("__BOX__", json.dumps(box))
    output.write_text(html, encoding="utf-8", newline="\n")
    log.info("Phone page: %d songs -> %s", len(songs), output)
    return output
