"""Docker player: admin page to create share links + public song pages.

Public (no login, token-protected):
    GET /s/{token}             song page (cover, lyrics, live lyrics, player)
    GET /s/{token}/audio.mp3   streamed audio (HTTP Range supported)
    GET /s/{token}/cover.jpg   cover art (also used for WhatsApp/Telegram previews)
    GET /s/{token}/download    mp3 download, only if the link allows it
Admin (HTTP Basic auth, ADMIN_USER / ADMIN_PASSWORD):
    GET /admin                 library + share links UI
"""
from __future__ import annotations

import logging
import secrets
from datetime import datetime
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse, Response
from fastapi.security import HTTPBasic, HTTPBasicCredentials
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel, Field

from . import songinfo
from .config import Config
from .library import Library, Song
from .shares import Shares

log = logging.getLogger(__name__)

APP_DIR = Path(__file__).parent
WEB_DIR = APP_DIR.parent / "web"  # shared with the static GitHub Pages player

PLACEHOLDER_SVG = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400"><defs><linearGradient id="g" x1="0" y1="0" '
    'x2="1" y2="1"><stop offset="0" stop-color="#3b2a5c"/><stop offset="1" stop-color="#c2410c"/></linearGradient>'
    '</defs><rect width="400" height="400" fill="url(#g)"/><text x="200" y="235" font-size="120" text-anchor="middle" '
    'fill="rgba(255,255,255,.55)" font-family="sans-serif">&#9835;</text></svg>'
)


class ShareRequest(BaseModel):
    song_id: str
    label: str = Field("", max_length=100)
    expires_days: int | None = Field(None, ge=1, le=3650)
    allow_download: bool = False


def create_app(cfg: Config | None = None) -> FastAPI:
    cfg = cfg or Config()
    library = Library(cfg.local_dir)
    shares = Shares(cfg.shares_db)
    templates = Jinja2Templates(directory=str(APP_DIR / "templates"))
    security = HTTPBasic(realm="suno-sync admin")

    app = FastAPI(title="suno-sync player", docs_url=None, redoc_url=None, openapi_url=None)
    app.mount("/static", StaticFiles(directory=str(WEB_DIR)), name="static")

    # ------------------------------------------------------------- helpers
    def admin(creds: HTTPBasicCredentials = Depends(security)) -> str:
        if not cfg.admin_password:
            raise HTTPException(503, "Admin disabled: set ADMIN_PASSWORD in .env")
        ok_user = secrets.compare_digest(creds.username.encode(), cfg.admin_user.encode())
        ok_pass = secrets.compare_digest(creds.password.encode(), cfg.admin_password.encode())
        if not (ok_user and ok_pass):
            raise HTTPException(401, "Unauthorized", headers={"WWW-Authenticate": 'Basic realm="suno-sync admin"'})
        return creds.username

    def base_url(request: Request) -> str:
        return cfg.public_base_url or str(request.base_url).rstrip("/")

    def share_song(token: str) -> tuple[dict[str, Any], Song]:
        share = shares.get(token)
        song = library.get(share["song_id"]) if share else None
        if not share or not song:
            raise HTTPException(404, "This link is not valid or has expired.")
        return share, song

    def cover_response(song: Song) -> Response:
        if song.cover:
            return FileResponse(song.cover, media_type="image/jpeg", headers={"Cache-Control": "public, max-age=86400"})
        data = songinfo.cover_from_id3(song.mp3)
        if data:
            return Response(data, media_type="image/jpeg", headers={"Cache-Control": "public, max-age=86400"})
        return Response(PLACEHOLDER_SVG, media_type="image/svg+xml")

    def nice_date(iso: str) -> str:
        try:
            return datetime.fromisoformat(iso.replace("Z", "+00:00")).strftime("%b %d, %Y")
        except ValueError:
            return iso[:10]

    # -------------------------------------------------------------- public
    @app.get("/", include_in_schema=False)
    def root() -> Response:
        return HTMLResponse("<!doctype html><title>suno-sync</title><p>Nothing to see here.</p>", status_code=404)

    @app.get("/healthz", include_in_schema=False)
    def healthz() -> dict[str, str]:
        return {"status": "ok"}

    @app.get("/s/{token}", response_class=HTMLResponse)
    def song_page(token: str, request: Request):
        share, song = share_song(token)
        base = base_url(request)
        data = song.public_dict()
        page = {
            "song": data,
            "audio_url": f"/s/{token}/audio.mp3",
            "cover_url": f"/s/{token}/cover.jpg",
            "download_url": f"/s/{token}/download" if share["allow_download"] else "",
            "share_url": f"{base}/s/{token}",
        }
        desc = " · ".join(filter(None, [f"Created {nice_date(song.created_at)}", data.get("tags") or ""]))
        return templates.TemplateResponse(
            request,
            "player.html",
            {
                "page": page,
                "title": song.title,
                "artist": data.get("artist") or "",
                "description": desc,
                "og_image": f"{base}/s/{token}/cover.jpg",
                "og_audio": f"{base}/s/{token}/audio.mp3",
                "og_url": f"{base}/s/{token}",
            },
            headers={"Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex"},
        )

    @app.get("/s/{token}/audio.mp3")
    def song_audio(token: str, request: Request):
        _, song = share_song(token)
        rng = request.headers.get("range", "")
        if not rng or rng.startswith("bytes=0-"):
            shares.count_play(token)
        return FileResponse(song.mp3, media_type="audio/mpeg", headers={"Cache-Control": "private, max-age=3600"})

    @app.get("/s/{token}/cover.jpg")
    def song_cover(token: str):
        _, song = share_song(token)
        return cover_response(song)

    @app.get("/s/{token}/download")
    def song_download(token: str):
        share, song = share_song(token)
        if not share["allow_download"]:
            raise HTTPException(403, "Downloads are not enabled for this link.")
        return FileResponse(song.mp3, media_type="audio/mpeg", filename=f"{song.title}.mp3")

    # --------------------------------------------------------------- admin
    @app.get("/admin", response_class=HTMLResponse)
    def admin_page(request: Request, _: str = Depends(admin)):
        return templates.TemplateResponse(request, "admin.html", {"base": base_url(request)})

    @app.get("/admin/api/songs")
    def admin_songs(request: Request, _: str = Depends(admin)):
        base = base_url(request)
        by_song: dict[str, list[dict[str, Any]]] = {}
        for s in shares.list():
            s["url"] = f"{base}/s/{s['token']}"
            by_song.setdefault(s["song_id"], []).append(s)
        out = []
        for song in library.songs():
            info = song.info
            out.append(
                {
                    "id": song.id,
                    "title": song.title,
                    "artist": info.get("artist") or "",
                    "created_at": song.created_at,
                    "tags": info.get("tags") or "",
                    "duration": info.get("duration"),
                    "timing": info.get("timing") or "none",
                    "static_link": info.get("static_link") or "",
                    "shares": by_song.get(song.id, []),
                }
            )
        return {"songs": out, "static_player": bool(cfg.static_player_url)}

    @app.get("/admin/song/{song_id}/cover.jpg")
    def admin_cover(song_id: str, _: str = Depends(admin)):
        song = library.get(song_id)
        if not song:
            raise HTTPException(404)
        return cover_response(song)

    def require_json(request: Request) -> None:
        # Blocks cross-site HTML form posts (they can't send application/json without CORS preflight).
        if request.headers.get("content-type", "").split(";")[0].strip() != "application/json":
            raise HTTPException(415, "Expected application/json")

    @app.post("/admin/api/shares", dependencies=[Depends(require_json)])
    def admin_create_share(req: ShareRequest, request: Request, _: str = Depends(admin)):
        if not library.get(req.song_id):
            raise HTTPException(404, "Unknown song")
        s = shares.create(req.song_id, req.label, req.expires_days, req.allow_download)
        s["url"] = f"{base_url(request)}/s/{s['token']}"
        return s

    @app.post("/admin/api/shares/{token}/revoke", dependencies=[Depends(require_json)])
    def admin_revoke(token: str, _: str = Depends(admin)):
        if not shares.revoke(token):
            raise HTTPException(404)
        return {"ok": True}

    @app.get("/admin/", include_in_schema=False)
    def admin_slash():
        return RedirectResponse("/admin")

    return app


def serve(cfg: Config) -> None:
    import uvicorn

    if not cfg.admin_password:
        log.warning("ADMIN_PASSWORD is empty - the /admin page is disabled until you set it.")
    uvicorn.run(
        create_app(cfg),
        host="0.0.0.0",
        port=cfg.web_port,
        proxy_headers=True,
        forwarded_allow_ips="*",
        log_level=cfg.log_level.lower(),
    )
