"""SQLite record of which Suno clips were already synced."""
from __future__ import annotations

import sqlite3
from datetime import datetime, timezone
from pathlib import Path


class State:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(path)
        self.db.execute(
            """CREATE TABLE IF NOT EXISTS synced (
                   clip_id     TEXT PRIMARY KEY,
                   title       TEXT,
                   created_at  TEXT,
                   synced_at   TEXT,
                   drive_file  TEXT
               )"""
        )
        self.db.commit()

    def is_synced(self, clip_id: str) -> bool:
        return self.db.execute("SELECT 1 FROM synced WHERE clip_id = ?", (clip_id,)).fetchone() is not None

    def mark(self, clip_id: str, title: str, created_at: str, drive_file: str = "") -> None:
        self.db.execute(
            "INSERT OR REPLACE INTO synced VALUES (?, ?, ?, ?, ?)",
            (clip_id, title, created_at, datetime.now(timezone.utc).isoformat(), drive_file),
        )
        self.db.commit()

    def count(self) -> int:
        return self.db.execute("SELECT COUNT(*) FROM synced").fetchone()[0]

    def close(self) -> None:
        self.db.close()
