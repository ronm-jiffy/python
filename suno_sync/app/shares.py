"""Share links for the Docker player: random tokens mapped to songs."""
from __future__ import annotations

import secrets
import sqlite3
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any


def _now() -> datetime:
    return datetime.now(timezone.utc)


class Shares:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute(
            """CREATE TABLE IF NOT EXISTS shares (
                   token          TEXT PRIMARY KEY,
                   song_id        TEXT NOT NULL,
                   label          TEXT,
                   created_at     TEXT NOT NULL,
                   expires_at     TEXT,
                   allow_download INTEGER NOT NULL DEFAULT 0,
                   revoked        INTEGER NOT NULL DEFAULT 0,
                   plays          INTEGER NOT NULL DEFAULT 0,
                   last_played    TEXT
               )"""
        )
        self.db.commit()

    def create(self, song_id: str, label: str = "", expires_days: int | None = None,
               allow_download: bool = False) -> dict[str, Any]:
        token = secrets.token_urlsafe(9)  # 72 bits, unguessable
        expires = (_now() + timedelta(days=expires_days)).isoformat() if expires_days else None
        with self._lock:
            self.db.execute(
                "INSERT INTO shares (token, song_id, label, created_at, expires_at, allow_download) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (token, song_id, label[:100], _now().isoformat(), expires, int(allow_download)),
            )
            self.db.commit()
        return self.get(token, include_inactive=True)  # type: ignore[return-value]

    def get(self, token: str, include_inactive: bool = False) -> dict[str, Any] | None:
        with self._lock:
            row = self.db.execute("SELECT * FROM shares WHERE token = ?", (token,)).fetchone()
        if not row:
            return None
        d = dict(row)
        d["active"] = not d["revoked"] and not (d["expires_at"] and datetime.fromisoformat(d["expires_at"]) < _now())
        if not include_inactive and not d["active"]:
            return None
        return d

    def list(self) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.db.execute("SELECT token FROM shares ORDER BY created_at DESC").fetchall()
        return [s for r in rows if (s := self.get(r["token"], include_inactive=True))]

    def revoke(self, token: str) -> bool:
        with self._lock:
            cur = self.db.execute("UPDATE shares SET revoked = 1 WHERE token = ?", (token,))
            self.db.commit()
        return cur.rowcount > 0

    def count_play(self, token: str) -> None:
        with self._lock:
            self.db.execute(
                "UPDATE shares SET plays = plays + 1, last_played = ? WHERE token = ?", (_now().isoformat(), token)
            )
            self.db.commit()
