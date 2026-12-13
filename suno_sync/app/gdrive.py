"""Google Drive upload using a personal OAuth token (works with regular @gmail accounts).

Service accounts can't be used here: they have no storage quota of their own,
so uploads into a personal "My Drive" fail. Instead you authorise once with
`python -m app auth-drive` and the refresh token is stored in /data.
"""
from __future__ import annotations

import logging
import os
from pathlib import Path

from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import InstalledAppFlow
from googleapiclient.discovery import build
from googleapiclient.errors import HttpError
from googleapiclient.http import MediaFileUpload

from .config import Config

log = logging.getLogger(__name__)

FOLDER_MIME = "application/vnd.google-apps.folder"


def _q(s: str) -> str:
    return s.replace("\\", "\\\\").replace("'", "\\'")


def authorize(cfg: Config, manual: bool = False) -> None:
    """Interactive one-time OAuth consent. Saves token to cfg.gdrive_token."""
    secret = Path(cfg.gdrive_client_secret)
    if not secret.is_file():
        raise SystemExit(
            f"Missing OAuth client file {secret}. Create a 'Desktop app' OAuth client in Google Cloud "
            "Console and save its JSON there (see README)."
        )
    port = cfg.gdrive_auth_port
    flow = InstalledAppFlow.from_client_secrets_file(str(secret), cfg.gdrive_scopes)

    if manual:
        # Works on headless/remote servers: the browser will fail to load the
        # localhost redirect; you just paste that URL back here.
        os.environ.setdefault("OAUTHLIB_INSECURE_TRANSPORT", "1")
        flow.redirect_uri = f"http://localhost:{port}/"
        url, _ = flow.authorization_url(access_type="offline", prompt="consent")
        print("\n1) Open this URL in any browser and approve access:\n\n" + url)
        print(
            "\n2) The browser will end on a 'localhost' page that fails to load - that's expected."
            "\n   Copy the FULL address from the address bar and paste it here:\n"
        )
        resp = input("> ").strip()
        flow.fetch_token(authorization_response=resp)
        creds = flow.credentials
    else:
        # Container port must be published (-p 8765:8765) and you open the URL
        # from a browser on the same machine.
        creds = flow.run_local_server(
            host="localhost",
            bind_addr="0.0.0.0",
            port=port,
            open_browser=False,
            access_type="offline",
            prompt="consent",
            authorization_prompt_message="Open this URL in your browser:\n{url}",
        )

    Path(cfg.gdrive_token).parent.mkdir(parents=True, exist_ok=True)
    Path(cfg.gdrive_token).write_text(creds.to_json(), encoding="utf-8")
    print(f"\nSaved Google token to {cfg.gdrive_token}")


class Drive:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        token = Path(cfg.gdrive_token)
        if not token.is_file():
            raise RuntimeError(f"No Google token at {token}. Run: docker compose run --rm -p 8765:8765 suno-sync auth-drive")
        creds = Credentials.from_authorized_user_file(str(token), cfg.gdrive_scopes)
        if not creds.valid:
            if creds.expired and creds.refresh_token:
                creds.refresh(Request())
                token.write_text(creds.to_json(), encoding="utf-8")
            else:
                raise RuntimeError("Google token invalid - re-run auth-drive")
        self.svc = build("drive", "v3", credentials=creds, cache_discovery=False)
        self._folder_cache: dict[tuple[str, str], str] = {}
        self.root_id = cfg.gdrive_folder_id or self.ensure_path(cfg.gdrive_folder_name)

    def ensure_path(self, path: str, parent: str = "root") -> str:
        """Folder id for a path like "audio/synced/suno_songs" (created as needed)."""
        for part in [p for p in path.replace("\\", "/").split("/") if p.strip()]:
            parent = self.ensure_folder(part.strip(), parent)
        return parent


    def ensure_folder(self, name: str, parent: str) -> str:
        key = (parent, name)
        if key in self._folder_cache:
            return self._folder_cache[key]
        q = (
            f"name = '{_q(name)}' and mimeType = '{FOLDER_MIME}' "
            f"and '{parent}' in parents and trashed = false"
        )
        res = self.svc.files().list(q=q, fields="files(id,name)", pageSize=1, spaces="drive").execute()
        files = res.get("files", [])
        if files:
            fid = files[0]["id"]
        else:
            meta = {"name": name, "mimeType": FOLDER_MIME, "parents": [parent]}
            fid = self.svc.files().create(body=meta, fields="id").execute()["id"]
            log.info("Created Drive folder '%s'", name)
        self._folder_cache[key] = fid
        return fid

    def parent_of(self, file_id: str) -> str | None:
        """Parent folder id, or None at the top (My Drive itself isn't visible with the drive.file scope)."""
        try:
            parents = self.svc.files().get(fileId=file_id, fields="parents").execute().get("parents")
        except HttpError:
            return None
        return parents[0] if parents else None

    def move(self, file_id: str, new_parent: str) -> list[str]:
        """Move a file into new_parent (keeps its id, so share links stay valid). Returns the folders it left."""
        cur = self.svc.files().get(fileId=file_id, fields="parents").execute().get("parents", [])
        if cur == [new_parent]:
            return []
        old = [p for p in cur if p != new_parent]
        self.svc.files().update(fileId=file_id, addParents=new_parent, removeParents=",".join(old), fields="id").execute()
        return old

    def find_any(self, name: str) -> list[str]:
        """Ids of non-trashed files with this name that the app can see (it only sees its own files)."""
        q = f"name = '{_q(name)}' and trashed = false and mimeType != '{FOLDER_MIME}'"
        res = self.svc.files().list(q=q, fields="files(id)", pageSize=10, spaces="drive").execute()
        return [f["id"] for f in res.get("files", [])]

    def subfolders(self, parent: str) -> list[dict]:
        q = f"'{parent}' in parents and mimeType = '{FOLDER_MIME}' and trashed = false"
        return self.svc.files().list(q=q, fields="files(id,name)", pageSize=200, spaces="drive").execute().get("files", [])

    def is_empty(self, folder_id: str) -> bool:
        res = self.svc.files().list(q=f"'{folder_id}' in parents and trashed = false", fields="files(id)",
                                    pageSize=1, spaces="drive").execute()
        return not res.get("files")

    def trash(self, file_id: str) -> None:
        self.svc.files().update(fileId=file_id, body={"trashed": True}, fields="id").execute()

    def find_file(self, name: str, parent: str) -> str | None:
        q = f"name = '{_q(name)}' and '{parent}' in parents and trashed = false"
        res = self.svc.files().list(q=q, fields="files(id)", pageSize=1, spaces="drive").execute()
        files = res.get("files", [])
        return files[0]["id"] if files else None

    def share_anyone_with_link(self, file_id: str) -> None:
        """'Anyone with the link can view' - needed for the static player to stream it."""
        self.svc.permissions().create(
            fileId=file_id, body={"type": "anyone", "role": "reader", "allowFileDiscovery": False}, fields="id"
        ).execute()

    def upload(self, local: Path, parent: str, mime: str, description: str = "") -> str:
        """Upload (or overwrite same-named file) and return the Drive file id."""
        media = MediaFileUpload(str(local), mimetype=mime, resumable=True)
        existing = self.find_file(local.name, parent)
        if existing:
            fid = self.svc.files().update(fileId=existing, media_body=media, fields="id").execute()["id"]
            log.info("  updated on Drive: %s", local.name)
        else:
            body = {"name": local.name, "parents": [parent]}
            if description:
                body["description"] = description[:4000]
            fid = self.svc.files().create(body=body, media_body=media, fields="id").execute()["id"]
            log.info("  uploaded to Drive: %s", local.name)
        return fid
