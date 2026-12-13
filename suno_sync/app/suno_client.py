"""Minimal client for Suno's (unofficial) web API.

Suno has no public API and no username/password login for scripts (it uses
Clerk with Google/Discord/Apple/phone sign-in + captcha). The reliable way is
to reuse your browser session: copy the Cookie header from suno.com, which
contains the long-lived Clerk "__client" cookie. From that we mint short-lived
JWTs (≈60 s) exactly like the website does, and call studio-api with them.
"""
from __future__ import annotations

import base64
import json
import logging
import time
import uuid
from dataclasses import dataclass
from typing import Any, Iterator

import requests

from .config import Config

log = logging.getLogger(__name__)


class SunoAuthError(RuntimeError):
    pass


@dataclass
class Clip:
    id: str
    title: str
    status: str
    audio_url: str
    image_url: str
    created_at: str  # ISO 8601
    lyrics: str
    tags: str
    description: str
    duration: float | None
    display_name: str
    handle: str
    model_name: str
    is_trashed: bool
    download_unlocked: bool
    raw: dict[str, Any]

    @classmethod
    def from_api(cls, d: dict[str, Any]) -> "Clip":
        meta = d.get("metadata") or {}
        return cls(
            id=d.get("id", ""),
            title=(d.get("title") or "").strip() or "Untitled",
            status=(d.get("status") or "").lower(),
            audio_url=d.get("audio_url") or "",
            image_url=d.get("image_large_url") or d.get("image_url") or "",
            created_at=d.get("created_at") or "",
            lyrics=meta.get("prompt") or "",
            tags=meta.get("tags") or "",
            description=meta.get("gpt_description_prompt") or "",
            duration=meta.get("duration"),
            display_name=d.get("display_name") or "",
            handle=d.get("handle") or "",
            model_name=d.get("major_model_version") or d.get("model_name") or "",
            is_trashed=bool(d.get("is_trashed")),
            # Suno now limits downloads per account; songs must be unlocked (Download button) first.
            # Missing field = older API / plan without limits -> treat as unlocked.
            download_unlocked=bool(d.get("is_download_unlocked", True)),
            raw=d,
        )

    @property
    def is_final(self) -> bool:
        """True for finished songs; False for previews still generating/streaming.

        While a song is being generated Suno exposes a streaming "preview"
        (status submitted/queued/streaming, audio served from audiopipe). Only
        status == complete with a real CDN mp3 is the final song.
        """
        if self.status != "complete":
            return False
        if not self.audio_url or "audiopipe" in self.audio_url:
            return False
        return True

    @property
    def mp3_url(self) -> str:
        """Legacy direct CDN URL. Suno now returns audio_url=.../api/forbidden; use SunoClient.download_url()."""
        if self.audio_url.endswith(".mp3"):
            return self.audio_url
        return f"https://cdn1.suno.ai/{self.id}.mp3"


class SunoClient:
    def __init__(self, cfg: Config):
        self.cfg = cfg
        self.http = requests.Session()
        self.device_id = str(uuid.uuid4())
        self.http.headers.update(
            {
                "User-Agent": cfg.user_agent,
                "Accept": "*/*",
                "Accept-Language": "en-US,en;q=0.9",
                "Origin": "https://suno.com",
                "Referer": "https://suno.com/",
            }
        )
        self._session_id: str | None = None
        self._auth_base: str | None = None
        self._jwt: str | None = None
        self._jwt_exp: float = 0.0
        self.user_display_name: str = ""

    # ------------------------------------------------------------------ auth
    def _cookie(self) -> str:
        cookie = self.cfg.load_cookie()
        if not cookie:
            raise SunoAuthError(
                "No Suno cookie configured. Set SUNO_COOKIE or put it in " + self.cfg.suno_cookie_file
            )
        if "__client" not in cookie:
            log.warning("The Suno cookie does not contain '__client'; authentication will probably fail.")
        return cookie

    def _clerk_params(self) -> dict[str, str]:
        return {
            "__clerk_api_version": self.cfg.clerk_api_version,
            "_clerk_js_version": self.cfg.clerk_js_version,
        }

    def _get_session_id(self) -> str:
        cookie = self._cookie()
        last_err: Exception | None = None
        for base in self.cfg.suno_auth_bases:
            try:
                r = self.http.get(
                    f"{base}/v1/client",
                    params=self._clerk_params(),
                    headers={"Cookie": cookie},
                    timeout=30,
                )
                if r.status_code != 200:
                    last_err = SunoAuthError(f"{base}: HTTP {r.status_code} {r.text[:200]}")
                    continue
                resp = (r.json() or {}).get("response") or {}
                sid = resp.get("last_active_session_id")
                if not sid:
                    sessions = resp.get("sessions") or []
                    sid = sessions[0]["id"] if sessions else None
                if not sid:
                    last_err = SunoAuthError(f"{base}: no active session in cookie (logged out / expired?)")
                    continue
                for s in resp.get("sessions") or []:
                    if s.get("id") == sid:
                        user = s.get("user") or {}
                        self.user_display_name = (
                            " ".join(filter(None, [user.get("first_name"), user.get("last_name")]))
                            or user.get("username")
                            or ""
                        )
                self._auth_base = base
                log.info("Suno session found via %s", base)
                return sid
            except requests.RequestException as e:
                last_err = e
        raise SunoAuthError(f"Could not get Suno session: {last_err}")

    def _refresh_jwt(self) -> None:
        if not self._session_id:
            self._session_id = self._get_session_id()
        r = self.http.post(
            f"{self._auth_base}/v1/client/sessions/{self._session_id}/tokens",
            params=self._clerk_params(),
            headers={"Cookie": self._cookie()},
            timeout=30,
        )
        if r.status_code in (401, 404):
            # Session rotated; look it up again once.
            self._session_id = self._get_session_id()
            r = self.http.post(
                f"{self._auth_base}/v1/client/sessions/{self._session_id}/tokens",
                params=self._clerk_params(),
                headers={"Cookie": self._cookie()},
                timeout=30,
            )
        if r.status_code != 200:
            raise SunoAuthError(f"Token refresh failed: HTTP {r.status_code} {r.text[:200]}")
        jwt = (r.json() or {}).get("jwt")
        if not jwt:
            raise SunoAuthError("Token refresh returned no jwt")
        self._jwt = jwt
        self._jwt_exp = _jwt_exp(jwt) or (time.time() + 50)

    def _token(self) -> str:
        if not self._jwt or time.time() > self._jwt_exp - 10:
            self._refresh_jwt()
        assert self._jwt
        return self._jwt

    def _api_headers(self) -> dict[str, str]:
        browser_token = base64.b64encode(json.dumps({"timestamp": int(time.time() * 1000)}).encode()).decode()
        return {
            "Authorization": f"Bearer {self._token()}",
            "Device-Id": self.device_id,
            "browser-token": json.dumps({"token": browser_token}),
            "Affiliate-Id": "undefined",
        }

    # ------------------------------------------------------------------- api
    def get_json(self, path: str) -> Any:
        url = path if path.startswith("http") else f"{self.cfg.suno_api_base}{path}"
        for attempt in range(4):
            r = self.http.get(url, headers=self._api_headers(), timeout=60)
            if r.status_code == 401 and attempt == 0:
                self._jwt = None
                continue
            if r.status_code in (429, 500, 502, 503, 504):
                wait = 5 * (attempt + 1)
                log.warning("Suno API %s -> HTTP %s, retrying in %ss", url, r.status_code, wait)
                time.sleep(wait)
                continue
            r.raise_for_status()
            return r.json()
        r.raise_for_status()
        return r.json()

    def feed_page(self, page: int) -> list[dict[str, Any]]:
        data = self.get_json(self.cfg.suno_feed_path.format(page=page))
        if isinstance(data, list):  # old /api/feed/ shape
            return data
        if isinstance(data, dict):
            for key in ("clips", "data", "items", "results"):
                if isinstance(data.get(key), list):
                    return data[key]
        log.warning("Unexpected feed response shape: %s", str(data)[:300])
        return []

    def iter_my_clips(self) -> Iterator[Clip]:
        """Your creations, newest first."""
        for page in range(self.cfg.max_pages):
            items = self.feed_page(page)
            if not items:
                return
            for d in items:
                yield Clip.from_api(d)
            if self.cfg.page_delay_sec:
                time.sleep(self.cfg.page_delay_sec)

    def get_aligned_lyrics(self, clip_id: str) -> dict[str, Any] | None:
        """Word-level lyric timestamps (what suno.com uses for its live lyrics). None if unavailable."""
        try:
            data = self.get_json(self.cfg.suno_aligned_lyrics_path.format(id=clip_id))
        except Exception as e:
            log.info("  no aligned lyrics for %s: %s", clip_id, e)
            return None
        return data if isinstance(data, dict) else None

    def download_url(self, clip: Clip) -> str:
        """Signed MP3 URL from Suno's official download endpoint (same call as the Download button).

        Only valid for songs that are already download-unlocked; never call it for locked
        songs, because unlocking spends one of the account's limited downloads.
        """
        if not clip.download_unlocked:
            raise RuntimeError(f"'{clip.title}' is not download-unlocked in Suno")
        if clip.audio_url.endswith(".mp3"):  # old API shape still exposing a direct mp3
            return clip.audio_url
        url = self.cfg.suno_download_url.format(id=clip.id)
        for attempt in range(6):
            r = self.http.get(url, headers=self._api_headers(), timeout=60)
            if r.status_code == 401 and attempt == 0:
                self._jwt = None
                continue
            if r.status_code in (202, 429, 500, 502, 503, 504):
                time.sleep(5 * (attempt + 1))
                continue
            r.raise_for_status()
            data = r.json()
            if data.get("download_url") and data.get("status", "ready") == "ready":
                return data["download_url"]
            log.info("  download for %s not ready yet (%s), waiting", clip.id, data.get("status"))
            time.sleep(5 * (attempt + 1))
        raise RuntimeError(f"Suno did not return a download URL for {clip.id}")

    def download(self, url: str, timeout: int = 180) -> bytes:
        """Download from Suno CDN (no auth needed, but send browser-like headers)."""
        for attempt in range(4):
            try:
                r = self.http.get(url, timeout=timeout)
                if r.status_code == 200 and r.content:
                    return r.content
                log.warning("Download %s -> HTTP %s", url, r.status_code)
            except requests.RequestException as e:
                log.warning("Download %s failed: %s", url, e)
            time.sleep(3 * (attempt + 1))
        raise RuntimeError(f"Failed to download {url}")


def _jwt_exp(jwt: str) -> float | None:
    try:
        payload = jwt.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        return float(json.loads(base64.urlsafe_b64decode(payload))["exp"])
    except Exception:
        return None
