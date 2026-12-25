#!/usr/bin/env python3
"""Build the static GitHub Pages bundle for the suno_sync song player."""

from __future__ import annotations

import json
import os
import shutil
import sys
from pathlib import Path


def build_site(output_dir: Path) -> None:
    web_dir = Path(__file__).resolve().parent
    output_dir.mkdir(parents=True, exist_ok=True)

    shutil.copy2(web_dir / "static-player.html", output_dir / "index.html")
    for filename in ("player.css", "player.js", "privacy.html"):
        shutil.copy2(web_dir / filename, output_dir / filename)

    # Private, password-encrypted "My songs" page (built by update_phone_page.bat)
    songs_page = web_dir / "songs.html"
    if songs_page.is_file():
        shutil.copy2(songs_page, output_dir / "songs.html")

    cfg = {
        "apiKey": os.environ.get("API_KEY", ""),
        "allowDownload": os.environ.get("ALLOW_DOWNLOAD", "").lower() == "true",
    }
    (output_dir / "config.js").write_text(
        "window.SUNO_PLAYER_CONFIG = " + json.dumps(cfg) + ";\n",
        encoding="utf-8",
    )
    (output_dir / ".nojekyll").touch()


if __name__ == "__main__":
    out = Path(sys.argv[1]) if len(sys.argv) > 1 else Path("_site")
    build_site(out)
