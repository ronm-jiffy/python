"""Configuration loaded from environment variables (see .env.example)."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _bool(name: str, default: bool) -> bool:
    val = os.getenv(name)
    if val is None or val.strip() == "":
        return default
    return val.strip().lower() in ("1", "true", "yes", "y", "on")


def _int(name: str, default: int) -> int:
    val = os.getenv(name)
    return int(val) if val and val.strip() else default


def _str(name: str, default: str = "") -> str:
    val = os.getenv(name)
    return val.strip() if val is not None else default


@dataclass
class Config:
    # --- Suno -------------------------------------------------------------
    # The full Cookie header copied from a logged-in suno.com browser session.
    # Must contain the "__client" cookie (Clerk session); used to mint short-lived JWTs.
    suno_cookie: str = field(default_factory=lambda: _str("SUNO_COOKIE"))
    suno_cookie_file: str = field(default_factory=lambda: _str("SUNO_COOKIE_FILE", "/data/suno_cookie.txt"))
    suno_api_base: str = field(default_factory=lambda: _str("SUNO_API_BASE", "https://studio-api.prod.suno.com"))
    # Clerk auth hosts, tried in order (Suno moved from clerk.suno.com to auth.suno.com).
    suno_auth_bases: list[str] = field(
        default_factory=lambda: [
            h.strip()
            for h in _str("SUNO_AUTH_BASES", "https://auth.suno.com,https://clerk.suno.com").split(",")
            if h.strip()
        ]
    )
    clerk_js_version: str = field(default_factory=lambda: _str("CLERK_JS_VERSION", "5.117.0"))
    clerk_api_version: str = field(default_factory=lambda: _str("CLERK_API_VERSION", "2025-11-10"))
    # Feed endpoint path; "{page}" is replaced with the page number.
    suno_feed_path: str = field(
        default_factory=lambda: _str(
            "SUNO_FEED_PATH",
            "/api/feed/v2?hide_disliked=false&hide_gen_stems=true&hide_studio_clips=true&page={page}",
        )
    )
    suno_aligned_lyrics_path: str = field(
        default_factory=lambda: _str("SUNO_ALIGNED_LYRICS_PATH", "/api/gen/{id}/aligned_lyrics/v2/")
    )
    # Official download endpoint (what the Download button calls). Returns a short-lived signed URL.
    # Only called for songs Suno reports as download-unlocked, so it never spends a download.
    suno_download_url: str = field(
        default_factory=lambda: _str("SUNO_DOWNLOAD_URL", "https://suno.com/a/api/download/clip/{id}?format=mp3")
    )
    user_agent: str = field(
        default_factory=lambda: _str(
            "SUNO_USER_AGENT",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        )
    )

    # --- What to sync -----------------------------------------------------
    artist_name: str = field(default_factory=lambda: _str("ARTIST_NAME"))  # empty -> Suno display name
    album_name: str = field(default_factory=lambda: _str("ALBUM_NAME", "Suno Creations"))
    # Only songs created on/after this date (YYYY-MM-DD). Empty = everything.
    sync_since: str = field(default_factory=lambda: _str("SYNC_SINCE"))
    include_trashed: bool = field(default_factory=lambda: _bool("INCLUDE_TRASHED", False))
    max_pages: int = field(default_factory=lambda: _int("MAX_PAGES", 200))
    # Stop paging after this many consecutive already-synced clips (0 = always scan everything).
    stop_after_known: int = field(default_factory=lambda: _int("STOP_AFTER_KNOWN", 40))
    page_delay_sec: int = field(default_factory=lambda: _int("PAGE_DELAY_SEC", 2))

    # --- Output -----------------------------------------------------------
    data_dir: Path = field(default_factory=lambda: Path(_str("DATA_DIR", "/data")))
    keep_local: bool = field(default_factory=lambda: _bool("KEEP_LOCAL", True))
    upload_image_file: bool = field(default_factory=lambda: _bool("UPLOAD_IMAGE_FILE", True))
    upload_lyrics_file: bool = field(default_factory=lambda: _bool("UPLOAD_LYRICS_FILE", True))
    # "flat" = all files in one folder, "month" = YYYY-MM subfolders, "song" = one folder per song
    folder_layout: str = field(default_factory=lambda: _str("FOLDER_LAYOUT", "month").lower())

    # --- Google Drive -----------------------------------------------------
    gdrive_enabled: bool = field(default_factory=lambda: _bool("GDRIVE_ENABLED", True))
    # Either give a folder ID (requires full "drive" scope) or a folder name the app creates.
    gdrive_folder_id: str = field(default_factory=lambda: _str("GDRIVE_FOLDER_ID"))
    gdrive_folder_name: str = field(default_factory=lambda: _str("GDRIVE_FOLDER_NAME", "audio/synced/suno_songs"))
    # Drive layout. "music": GDRIVE_FOLDER_NAME holds only the mp3s + .lrc timed lyrics (sync it to a
    # phone / music player); covers, lyrics .txt and info .json go to GDRIVE_EXTRAS_FOLDER.
    # "folders": everything together in month folders, like FOLDER_LAYOUT. Folder names may be paths
    # from My Drive, e.g. "audio/synced/suno_songs".
    gdrive_layout: str = field(default_factory=lambda: _str("GDRIVE_LAYOUT", "music").lower())
    gdrive_extras_folder: str = field(default_factory=lambda: _str("GDRIVE_EXTRAS_FOLDER", "audio/suno_sync_extras"))
    gdrive_client_secret: str = field(
        default_factory=lambda: _str("GDRIVE_CLIENT_SECRET", "/data/google_client_secret.json")
    )
    gdrive_token: str = field(default_factory=lambda: _str("GDRIVE_TOKEN", "/data/google_token.json"))
    gdrive_auth_port: int = field(default_factory=lambda: _int("GDRIVE_AUTH_PORT", 8765))

    # Give every uploaded mp3/jpg/json "anyone with the link can view" so the
    # static GitHub Pages player can stream them. Off by default.
    gdrive_link_sharing: bool = field(default_factory=lambda: _bool("GDRIVE_LINK_SHARING", False))

    # --- Sharing / players ------------------------------------------------
    # Static player (GitHub Pages) base URL, e.g. https://ronm-jiffy.github.io/python/
    static_player_url: str = field(default_factory=lambda: _str("STATIC_PLAYER_URL"))
    # Public URL of the Docker player (e.g. Cloudflare Tunnel hostname), used in share links
    public_base_url: str = field(default_factory=lambda: _str("PUBLIC_BASE_URL").rstrip("/"))
    admin_user: str = field(default_factory=lambda: _str("ADMIN_USER", "admin"))
    admin_password: str = field(default_factory=lambda: _str("ADMIN_PASSWORD"))
    web_port: int = field(default_factory=lambda: _int("WEB_PORT", 8080))

    # --- Scheduling -------------------------------------------------------
    interval_minutes: int = field(default_factory=lambda: _int("INTERVAL_MINUTES", 60))
    log_level: str = field(default_factory=lambda: _str("LOG_LEVEL", "INFO").upper())

    @property
    def gdrive_scopes(self) -> list[str]:
        # drive.file only lets the app see files/folders it created itself; an
        # existing user folder (GDRIVE_FOLDER_ID) needs the full drive scope.
        if self.gdrive_folder_id:
            return ["https://www.googleapis.com/auth/drive"]
        return ["https://www.googleapis.com/auth/drive.file"]

    @property
    def local_dir(self) -> Path:
        return self.data_dir / "songs"

    @property
    def state_db(self) -> Path:
        return self.data_dir / "state.sqlite3"

    @property
    def shares_db(self) -> Path:
        return self.data_dir / "shares.sqlite3"

    def static_link(self, info_file_id: str) -> str:
        if not self.static_player_url or not info_file_id:
            return ""
        base = self.static_player_url if self.static_player_url.endswith("/") else self.static_player_url + "/"
        return f"{base}#{info_file_id}"

    def load_cookie(self) -> str:
        """Cookie from env, else from cookie file (lets you rotate it without restarting compose)."""
        p = Path(self.suno_cookie_file)
        if p.is_file():
            text = p.read_text(encoding="utf-8").strip()
            if text:
                return text
        return self.suno_cookie
