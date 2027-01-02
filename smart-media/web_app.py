"""FastAPI Mobile Web App backend for smart-media (Phase 4).

Exposes REST + SSE endpoints for living-room phone control:
- Search movies & series (Cinemeta)
- Quality-ranked torrents tailored to Samsung QE65Q80T (Torrentio + optional Prowlarr)
- Hebrew subtitle discovery (OpenSubtitles v3 + optional API)
- Live Pre-buffer / Peers / MB/s vs Bitrate telemetry over SSE (/api/events)
- Remote controls (Play / Pause / Seek / Stop)
- Samsung TV Wake-on-LAN & HDMI-eARC Soft Reboot (samsungtvws KEY_POWER hold)
"""

from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import json
import queue
from pathlib import Path
from typing import Any, Dict, List, Optional

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, PlainTextResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app_logger import get_log_file_path, get_logger, read_recent_logs
from config import Config
from download_manager import DownloadManager
from earc_diagnostics import (
    EarcAutoHealWatchdog,
    ProbeResult,
    control_ambeo_calibration,
    diagnose_earc_health,
    get_ambeo_calibration_status,
    perform_earc_soft_reset,
    restart_ambeo_soundbar,
)

web_logger = get_logger("web_app")
from history_store import HistoryStore, extract_release_group
from local_media import LocalMediaIndex
from mcp_server import mount_mcp_routes
from memories_index import MemoriesIndex
from media_search import (
    build_series_episode_catalog,
    fetch_all_torrent_streams,
    fetch_cinemeta_raw_meta,
    fetch_prowlarr_streams,
    fetch_torrentio_streams,
    fetch_torrentsdb_streams,
    format_release_date,
    get_title_metadata,
    resolve_series_episode_status,
    search_titles,
)
from playback_manager import PlaybackManager
from quality_scorer import ScoredCandidate, TorrentCandidate, rank_candidates, score_candidate
from recommendations import build_home_recommendations, clear_recommendation_cache, validate_tmdb_key
from stremio_sync import (
    create_stremio_link,
    import_stremio_json_to_store,
    read_stremio_link,
    sync_stremio_to_store,
)
from subtitles import fetch_all_subtitles, fetch_opensubtitles_v3
from tv_control import get_tv_info, power_off_tv, send_remote_key, soft_reboot_tv, wake_on_lan


STATIC_DIR = Path(__file__).resolve().parent / "static"


class PlayRequest(BaseModel):
    title: str
    imdb_id: str = ""
    year: str = ""
    poster: str = ""
    media_type: str = "movie"
    season: Optional[int] = None
    episode: Optional[int] = None
    runtime_minutes: float = 120.0
    candidates: List[Dict[str, Any]] = Field(default_factory=list)
    max_size_gb: Optional[float] = None
    fit_free_space: bool = False
    subtitle_mode: str = "auto"  # "auto" | "none" | "custom"
    subtitle_url: str = ""
    subtitle_name: str = ""
    prebuffer_mb: float = 35.0
    fail_fast_sec: float = 16.0
    auto_fallback: bool = True
    resume_from_sec: Optional[float] = None
    from_start: bool = False
    max_attempts: int = 20


class SeekRequest(BaseModel):
    seconds: Optional[float] = None
    delta: Optional[float] = None


class SwitchSubtitleRequest(BaseModel):
    subtitle_mode: str = "custom"  # "custom" | "auto" | "none"
    subtitle_url: str = ""
    subtitle_name: str = ""
    subtitle_lang: str = "heb"


class SoftRebootRequest(BaseModel):
    hold_seconds: float = 3.5


class SubtitleOffsetRequest(BaseModel):
    delta: Optional[float] = None
    offset_sec: Optional[float] = None


class RemoteKeyRequest(BaseModel):
    key: str


class StremioSyncRequest(BaseModel):
    email: str = ""
    password: str = ""
    auth_key: str = ""


class StremioJsonImportRequest(BaseModel):
    data: Any


class StremioLinkPollRequest(BaseModel):
    code: str


class SettingsUpdateRequest(BaseModel):
    tmdb_api_key: Optional[str] = None
    ambeo_ip: Optional[str] = None
    notify_webhook_url: Optional[str] = None


class EarcSoftResetRequest(BaseModel):
    strategy: str = "auto"  # "auto" | "audio_toggle" | "ambeo_reboot" | "soft_reboot"
    dry_run: bool = False
    hold_seconds: float = 3.5


class AmbeoActionRequest(BaseModel):
    dry_run: bool = False


class AmbeoCalibrationRequest(BaseModel):
    action: str = "start"  # "start" | "stop"
    dry_run: bool = False


class LocalFoldersRequest(BaseModel):
    movies_dir: Optional[str] = None
    series_dir: Optional[str] = None


class LocalScanRequest(BaseModel):
    force: bool = False


class DownloadRequest(BaseModel):
    title: str
    imdb_id: str = ""
    year: str = ""
    poster: str = ""
    media_type: str = "movie"
    season: Optional[int] = None
    episode: Optional[int] = None
    runtime_minutes: float = 120.0
    candidates: List[Dict[str, Any]] = Field(default_factory=list)
    max_size_gb: Optional[float] = None
    fit_free_space: bool = False


class DismissHistoryRequest(BaseModel):
    imdb_id: str
    media_type: str = "movie"
    season: Optional[int] = None
    episode: Optional[int] = None


class MemoriesReindexRequest(BaseModel):
    force: bool = False
    generate_thumbs: bool = True


class MemoryUpdateRequest(BaseModel):
    title: Optional[str] = None
    year: Optional[int] = None
    date: Optional[str] = None
    location: Optional[str] = None
    category: Optional[str] = None
    collection: Optional[str] = None
    tags: Optional[List[str]] = None
    is_raw: Optional[bool] = None


def _serialize_scored(item: ScoredCandidate, rank: Optional[int] = None) -> Dict[str, Any]:
    c = item.candidate
    t = item.tags
    return {
        "rank": rank,
        "score": item.score,
        "blocked": item.blocked,
        "block_reason": item.block_reason,
        "breakdown": item.breakdown,
        "title": c.title,
        "info_hash": c.info_hash,
        "file_idx": c.file_idx,
        "size_bytes": c.size_bytes,
        "size_gb": round(item.size_gb, 2),
        "seeders": c.seeders,
        "provider": c.provider,
        "raw_description": c.raw_description,
        "magnet": c.magnet,
        "tags": {
            "resolution": t.resolution,
            "hdr_formats": t.hdr_formats,
            "is_dv_only": t.is_dv_only,
            "video_codec": t.video_codec,
            "audio_codec": t.audio_codec,
            "source_type": t.source_type,
            "needs_audio_remux": t.needs_audio_remux,
            "estimated_bitrate_mbps": round(t.estimated_bitrate_mbps, 1),
        },
    }


def create_app(
    config: Optional[Config] = None,
    manager: Optional[PlaybackManager] = None,
    history_store: Optional[HistoryStore] = None,
    local_media: Optional[LocalMediaIndex] = None,
    download_manager: Optional[DownloadManager] = None,
    memories_index: Optional[MemoriesIndex] = None,
    start_watchdog: bool = False,
) -> FastAPI:
    cfg = config or Config()
    store = history_store or (manager.history_store if manager else HistoryStore())
    lm = local_media or (manager.local_media if (manager and manager.local_media) else LocalMediaIndex(history_store=store))
    pm = manager or PlaybackManager(config=cfg, history_store=store, local_media=lm)
    if pm.local_media is None:
        pm.local_media = lm
    dm = download_manager or DownloadManager(
        config=cfg,
        history_store=store,
        local_media=lm,
        ts_client=pm.ts_client,
    )
    pm.download_manager = dm
    mem = memories_index or MemoriesIndex()

    earc_watchdog = EarcAutoHealWatchdog(
        get_tv_ip=lambda: cfg.tv_ip,
        get_ambeo_ip=lambda: store.get_setting("ambeo_ip").strip() or cfg.ambeo_ip,
    )
    if start_watchdog:
        earc_watchdog.start()

    app = FastAPI(title="smart-media", version="5.1")
    app.state.config = cfg
    app.state.store = store
    app.state.local_media = lm
    app.state.manager = pm
    app.state.downloads = dm
    app.state.memories = mem
    app.state.earc_watchdog = earc_watchdog

    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_methods=["*"],
        allow_headers=["*"],
    )
    # GZip HTML/JSON responses (6x smaller for TV), while strictly bypassing SSE streams
    class _SafeGZipMiddleware:
        def __init__(self, app_asgi, minimum_size: int = 1000):
            self.raw_app = app_asgi
            self.gzip_app = GZipMiddleware(app_asgi, minimum_size=minimum_size)

        async def __call__(self, scope, receive, send):
            path = scope.get("path", "") if scope.get("type") == "http" else ""
            if path.endswith("/events") or path.endswith("/sse"):
                await self.raw_app(scope, receive, send)
            else:
                await self.gzip_app(scope, receive, send)

    app.add_middleware(_SafeGZipMiddleware, minimum_size=1000)

    if STATIC_DIR.is_dir():
        app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

    @app.get("/", include_in_schema=False)
    def index() -> FileResponse:
        index_file = STATIC_DIR / "index.html"
        if not index_file.is_file():
            raise HTTPException(status_code=404, detail="Frontend static/index.html not found")
        return FileResponse(str(index_file))

    @app.get("/api/health")
    def api_health() -> Dict[str, Any]:
        ts_ok = False
        ts_ver = ""
        try:
            ts_ver = pm.ts_client.ping()
            ts_ok = True
        except Exception:
            pass

        tv_ok = False
        tv_name = ""
        tv_model = ""
        if cfg.tv_ip:
            try:
                info = get_tv_info(cfg.tv_ip, timeout=1.5)
                tv_ok = True
                tv_name = info.name
                tv_model = info.model_name
            except Exception:
                pass

        return {
            "ok": True,
            "torrserver": {"online": ts_ok, "version": ts_ver, "url": cfg.torrserver_url},
            "tv": {
                "online": tv_ok,
                "ip": cfg.tv_ip,
                "mac": cfg.tv_mac,
                "name": tv_name,
                "model": tv_model,
            },
            "status": pm.get_state().get("status", "idle"),
        }

    @app.get("/api/search")
    def api_search(
        q: str = Query(..., min_length=1),
        type: str = Query("movie", pattern="^(movie|series)$"),
        limit: int = Query(12, ge=1, le=25),
    ) -> Dict[str, Any]:
        try:
            tmdb_key = store.get_setting("tmdb_api_key").strip()
            titles = search_titles(q, media_type=type, limit=limit, tmdb_api_key=tmdb_key)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Search failed: {exc}") from exc

        return {
            "query": q,
            "type": type,
            "results": [
                {
                    "imdb_id": t.imdb_id,
                    "name": t.name,
                    "year": t.year,
                    "media_type": t.media_type,
                    "runtime_minutes": t.runtime_minutes,
                    "poster": t.poster,
                }
                for t in titles
            ],
        }

    @app.get("/api/streams/{imdb_id}")
    def api_streams(
        imdb_id: str,
        type: str = Query("movie", pattern="^(movie|series)$"),
        season: Optional[int] = Query(None, ge=1),
        episode: Optional[int] = Query(None, ge=1),
        runtime: Optional[float] = Query(None, gt=0),
        limit: int = Query(60, ge=1, le=120),
    ) -> Dict[str, Any]:
        meta = get_title_metadata(imdb_id, media_type=type)
        effective_runtime = runtime or (meta.runtime_minutes if meta else (45.0 if type == "series" else 120.0))

        local_hit = lm.find_local_media(
            imdb_id=imdb_id,
            title=meta.name if meta else "",
            media_type=type,
            season=season,
            episode=episode,
            scan_if_missing=True,
        )
        active_dl = dm.find_active_download(
            imdb_id=imdb_id,
            media_type=type,
            season=season,
            episode=episode,
        )

        candidates = []
        try:
            candidates.extend(
                fetch_all_torrent_streams(
                    imdb_id,
                    media_type=type,
                    season=season,
                    episode=episode,
                    primary_fn=fetch_torrentio_streams,
                    backup_fn=fetch_torrentsdb_streams,
                )
            )
        except Exception as exc:
            if local_hit is None:
                raise HTTPException(status_code=502, detail=f"Torrent lookup failed: {exc}") from exc

        if cfg.prowlarr_url and cfg.prowlarr_api_key and meta:
            try:
                candidates.extend(
                    fetch_prowlarr_streams(meta.name, base_url=cfg.prowlarr_url, api_key=cfg.prowlarr_api_key)
                )
            except Exception:
                pass

        all_scored = rank_candidates(
            candidates,
            runtime_minutes=effective_runtime,
            require_seeders=True,
            include_blocked=True,
        )
        playable = [s for s in all_scored if not s.blocked]
        blocked = [s for s in all_scored if s.blocked]

        # Apply persisted local torrent reliability penalties/boosts (-40 crash, -15 fail-fast, +15 smooth)
        # PLUS Continue Watching torrent cache boost (+25 exact working torrent, +12 same series release group)
        preferred = store.get_preferred_torrent(
            imdb_id=imdb_id,
            media_type=type,
            season=season,
            episode=episode,
        )
        if preferred and preferred.get("exact") and preferred.get("torrent"):
            pref_ih = str(preferred["info_hash"]).lower()
            if pref_ih and not any(s.candidate.info_hash == pref_ih for s in playable):
                pt = preferred["torrent"]
                tc = TorrentCandidate(
                    title=str(pt.get("title") or pref_ih),
                    info_hash=pref_ih,
                    file_idx=pt.get("file_idx"),
                    size_bytes=int(pt.get("size_bytes") or 0),
                    seeders=max(1, int(pt.get("seeders") or 1)),
                    provider=str(pt.get("provider") or "Saved"),
                    raw_description=str(pt.get("title") or ""),
                    magnet=str(pt.get("magnet") or f"magnet:?xt=urn:btih:{pref_ih}"),
                )
                scored_saved = score_candidate(tc, runtime_minutes=effective_runtime, require_seeders=False)
                if not scored_saved.blocked:
                    playable.insert(0, scored_saved)

        health_map = store.get_torrent_health_map([s.candidate.info_hash for s in playable])
        saved_match_map: Dict[str, str] = {}
        pref_hash = str((preferred or {}).get("info_hash") or "").lower()
        pref_group = str((preferred or {}).get("release_group") or "").lower()
        pref_exact = bool((preferred or {}).get("exact"))

        for s in playable:
            h = health_map.get(s.candidate.info_hash)
            if h and h["score_delta"] != 0.0:
                s.score = round(s.score + float(h["score_delta"]), 2)
                s.breakdown["local_history"] = float(h["score_delta"])
            has_crash = bool(h and int(h.get("crash_count") or 0) > 0)
            if not has_crash:
                if pref_exact and pref_hash and s.candidate.info_hash == pref_hash:
                    s.score = round(s.score + 25.0, 2)
                    s.breakdown["continue_watching_cache"] = 25.0
                    saved_match_map[s.candidate.info_hash] = "exact"
                elif pref_group and extract_release_group(s.candidate.title).lower() == pref_group:
                    s.score = round(s.score + 12.0, 2)
                    s.breakdown["series_release_group"] = 12.0
                    saved_match_map[s.candidate.info_hash] = "group"

        playable.sort(key=lambda item: (item.score, item.candidate.seeders), reverse=True)

        saved_progress = store.get_item_progress(
            imdb_id=imdb_id,
            media_type=type,
            season=season,
            episode=episode,
        )

        serialized_playable = []
        for i, s in enumerate(playable[:limit], start=1):
            row = _serialize_scored(s, rank=i)
            row["health"] = health_map.get(s.candidate.info_hash)
            row["saved_match"] = saved_match_map.get(s.candidate.info_hash, "")
            serialized_playable.append(row)

        raw_meta = fetch_cinemeta_raw_meta(imdb_id, media_type=type)
        release_date = ""
        episode_title = ""
        episode_overview = ""
        description = ""
        imdb_rating = ""
        genres: List[str] = []
        cast: List[str] = []
        director: List[str] = []
        background = ""
        catalog = None
        if isinstance(raw_meta, dict):
            description = str(raw_meta.get("description") or "").strip()
            imdb_rating = str(raw_meta.get("imdbRating") or "").strip()
            genres = [str(g) for g in (raw_meta.get("genres") or []) if g][:5]
            cast = [str(c) for c in (raw_meta.get("cast") or []) if c][:5]
            director = [str(d) for d in (raw_meta.get("director") or []) if d][:2]
            background = str(raw_meta.get("background") or "").strip()
            if type == "series":
                catalog = build_series_episode_catalog(raw_meta)
                if season and episode:
                    ep_st = resolve_series_episode_status(raw_meta, season, episode, is_completed=False)
                    release_date = ep_st.get("release_date", "")
                    episode_title = ep_st.get("episode_title", "")
                    for v in raw_meta.get("videos") or []:
                        if isinstance(v, dict):
                            try:
                                if int(v.get("season") or 0) == season and int(v.get("episode") or v.get("number") or 0) == episode:
                                    episode_overview = str(v.get("overview") or v.get("description") or "").strip()
                                    break
                            except (TypeError, ValueError):
                                continue
            else:
                release_date = format_release_date(str(raw_meta.get("released") or ""))

        return {
            "imdb_id": imdb_id,
            "meta": {
                "name": meta.name if meta else imdb_id,
                "year": meta.year if meta else "",
                "runtime_minutes": effective_runtime,
                "poster": meta.poster if meta else "",
                "release_date": release_date,
                "episode_title": episode_title,
                "episode_overview": episode_overview,
                "description": description,
                "imdb_rating": imdb_rating,
                "genres": genres,
                "cast": cast,
                "director": director,
                "background": background,
            },
            "catalog": catalog,
            "progress": saved_progress,
            "local_media": local_hit,
            "active_download": active_dl,
            "total": len(all_scored),
            "playable_count": len(playable),
            "blocked_count": len(blocked),
            "playable": serialized_playable,
            "blocked": [_serialize_scored(s, rank=None) for s in blocked[:15]],
        }

    @app.get("/api/subtitles/{imdb_id}")
    def api_subtitles(
        imdb_id: str,
        type: str = Query("movie", pattern="^(movie|series)$"),
        season: Optional[int] = Query(None, ge=1),
        episode: Optional[int] = Query(None, ge=1),
        release_hint: str = Query(""),
    ) -> Dict[str, Any]:
        """Return Hebrew (Wizdom + OpenSubtitles) & English subtitles (Hebrew first, then English)."""
        try:
            subs = fetch_all_subtitles(
                imdb_id=imdb_id,
                media_type=type,
                season=season,
                episode=episode,
                release_hint=release_hint,
                languages=("heb", "eng"),
            )
        except Exception:
            subs = []

        heb_subs = [s for s in subs if s.lang == "heb"][:20]
        eng_subs = [s for s in subs if s.lang == "eng"][:15]
        combined = heb_subs + eng_subs

        return {
            "imdb_id": imdb_id,
            "count": len(combined),
            "hebrew_count": len(heb_subs),
            "english_count": len(eng_subs),
            "subtitles": [
                {
                    "id": s.sub_id,
                    "lang": s.lang,
                    "lang_label": "עברית" if s.lang == "heb" else "English",
                    "source": s.source,
                    "url": s.url,
                    "release_name": (
                        f"[Wizdom] {s.release_name}" if s.source == "wizdom" and s.release_name
                        else (s.release_name or (f"עברית #{i}" if s.lang == "heb" else f"English #{i}"))
                    ),
                    "fps": s.fps,
                    "score": s.score,
                }
                for i, s in enumerate(combined, start=1)
            ],
        }

    @app.post("/api/play")
    def api_play(req: PlayRequest) -> Dict[str, Any]:
        try:
            return pm.start_playback(
                title=req.title,
                imdb_id=req.imdb_id,
                candidates=req.candidates,
                year=req.year,
                poster=req.poster,
                media_type=req.media_type,
                season=req.season,
                episode=req.episode,
                runtime_minutes=req.runtime_minutes,
                subtitle_mode=req.subtitle_mode,
                subtitle_url=req.subtitle_url,
                subtitle_name=req.subtitle_name,
                prebuffer_mb=req.prebuffer_mb,
                fail_fast_sec=req.fail_fast_sec,
                auto_fallback=req.auto_fallback,
                resume_from_sec=req.resume_from_sec,
                from_start=req.from_start,
                max_attempts=req.max_attempts,
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/status")
    def api_status() -> Dict[str, Any]:
        return pm.get_state()

    @app.get("/api/events")
    async def api_events() -> StreamingResponse:
        sub_q = pm.subscribe()

        async def _event_generator():
            try:
                while True:
                    try:
                        payload = await asyncio.to_thread(sub_q.get, True, 15.0)
                        yield f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"
                    except queue.Empty:
                        yield ": keepalive\n\n"
            except asyncio.CancelledError:
                pass
            finally:
                pm.unsubscribe(sub_q)

        return StreamingResponse(
            _event_generator(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.post("/api/remote/play")
    def api_remote_play() -> Dict[str, Any]:
        try:
            return pm.remote_play()
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Play failed: {exc}") from exc

    @app.post("/api/remote/pause")
    def api_remote_pause() -> Dict[str, Any]:
        try:
            return pm.remote_pause()
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Pause failed: {exc}") from exc

    @app.post("/api/remote/seek")
    def api_remote_seek(req: SeekRequest) -> Dict[str, Any]:
        try:
            return pm.remote_seek(seconds=req.seconds, delta=req.delta)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Seek failed: {exc}") from exc

    @app.post("/api/remote/stop")
    def api_remote_stop() -> Dict[str, Any]:
        return pm.stop(notify_idle=True)

    @app.post("/api/remote/subtitle")
    def api_remote_subtitle(req: SwitchSubtitleRequest) -> Dict[str, Any]:
        try:
            return pm.switch_subtitle(
                subtitle_mode=req.subtitle_mode,
                subtitle_url=req.subtitle_url,
                subtitle_name=req.subtitle_name,
                subtitle_lang=req.subtitle_lang,
            )
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Subtitle switch failed: {exc}") from exc

    @app.post("/api/remote/subtitle-offset")
    def api_remote_subtitle_offset(req: SubtitleOffsetRequest) -> Dict[str, Any]:
        try:
            return pm.adjust_subtitle_offset(delta_sec=req.delta, offset_sec=req.offset_sec)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Subtitle offset failed: {exc}") from exc

    @app.post("/api/remote/subtitle-autosync")
    def api_remote_subtitle_autosync() -> Dict[str, Any]:
        try:
            return pm.auto_sync_subtitles()
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"Subtitle auto-sync failed: {exc}") from exc

    @app.post("/api/tv/wake")
    def api_tv_wake() -> Dict[str, Any]:
        if not cfg.tv_mac:
            raise HTTPException(status_code=400, detail="SMART_MEDIA_TV_MAC is not configured")
        wake_on_lan(cfg.tv_mac, tv_ip=cfg.tv_ip)
        return {"ok": True, "mac": cfg.tv_mac, "tv_ip": cfg.tv_ip}

    @app.post("/api/tv/power-off")
    def api_tv_power_off() -> Dict[str, Any]:
        if not cfg.tv_ip:
            raise HTTPException(status_code=400, detail="SMART_MEDIA_TV_IP is not configured")
        try:
            pm.stop(notify_idle=True)
        except Exception:
            pass
        try:
            return power_off_tv(
                tv_ip=cfg.tv_ip,
                port=cfg.tv_ws_port,
                token_file=cfg.tv_token_file,
            )
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail=f"Power Off failed: {exc}",
            ) from exc

    @app.post("/api/tv/soft-reboot")
    def api_tv_soft_reboot(req: SoftRebootRequest = SoftRebootRequest()) -> Dict[str, Any]:
        if not cfg.tv_ip:
            raise HTTPException(status_code=400, detail="SMART_MEDIA_TV_IP is not configured")
        try:
            return soft_reboot_tv(
                tv_ip=cfg.tv_ip,
                port=cfg.tv_ws_port,
                token_file=cfg.tv_token_file,
                hold_seconds=req.hold_seconds,
            )
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail=f"Soft Reboot failed (אם זו הפעם הראשונה, אשר את בקשת החיבור על מסך הטלוויזיה): {exc}",
            ) from exc

    @app.post("/api/tv/key")
    def api_tv_key(req: RemoteKeyRequest) -> Dict[str, Any]:
        if not cfg.tv_ip:
            raise HTTPException(status_code=400, detail="SMART_MEDIA_TV_IP is not configured")
        ok = send_remote_key(
            tv_ip=cfg.tv_ip,
            key=req.key,
            port=cfg.tv_ws_port,
            token_file=cfg.tv_token_file,
        )
        if not ok:
            raise HTTPException(status_code=500, detail="samsungtvws not installed")
        return {"ok": True, "key": req.key}

    # --- Phase 5: Continue Watching, Stremio Sync, Recommendations & Settings ---

    @app.get("/api/home")
    def api_home() -> Dict[str, Any]:
        cw_raw = store.get_continue_watching(limit=36)

        def _enrich_cw_item(item: Dict[str, Any]) -> Dict[str, Any]:
            enriched = dict(item)
            enriched.setdefault("available", True)
            enriched.setdefault("caught_up", False)
            enriched.setdefault("upcoming", False)
            enriched.setdefault("release_date", "")
            enriched.setdefault("episode_title", "")
            if enriched.get("media_type") == "memory":
                raw_id = str(enriched.get("imdb_id") or "")
                mem_id = raw_id[4:] if raw_id.startswith("mem_") else raw_id
                enriched["memory_id"] = mem_id
                mem_item = mem.get_item(mem_id)
                if mem_item is not None:
                    enriched["title"] = mem_item.get("title") or enriched.get("title")
                    enriched["year"] = str(mem_item.get("year") or enriched.get("year") or "")
                    enriched["poster"] = mem_item.get("thumb_url") or enriched.get("poster") or ""
                    enriched["location"] = mem_item.get("location") or ""
                    enriched["collection"] = mem_item.get("collection") or ""
                    enriched["available"] = Path(str(mem_item.get("file_path") or "")).is_file()
                return enriched
            try:
                raw_meta = fetch_cinemeta_raw_meta(enriched["imdb_id"], media_type=enriched["media_type"], timeout=4.0)
                if enriched["media_type"] == "series":
                    was_completed = bool(enriched.get("is_next_episode"))
                    cur_s = enriched.get("watched_season") if was_completed else enriched.get("season")
                    cur_e = enriched.get("watched_episode") if was_completed else enriched.get("episode")
                    ep_st = resolve_series_episode_status(
                        raw_meta,
                        current_season=cur_s,
                        current_episode=cur_e,
                        is_completed=was_completed,
                    )
                    enriched["available"] = bool(ep_st["available"])
                    enriched["caught_up"] = bool(ep_st["caught_up"])
                    enriched["upcoming"] = bool(ep_st["upcoming"])
                    enriched["season"] = ep_st["season"]
                    enriched["episode"] = ep_st["episode"]
                    enriched["release_date"] = ep_st["release_date"]
                    enriched["episode_title"] = ep_st["episode_title"]
                elif isinstance(raw_meta, dict):
                    enriched["release_date"] = format_release_date(str(raw_meta.get("released") or ""))
            except Exception:
                pass
            return enriched

        if cw_raw:
            with ThreadPoolExecutor(max_workers=min(6, len(cw_raw))) as pool:
                cw_enriched = list(pool.map(_enrich_cw_item, cw_raw))
        else:
            cw_enriched = []

        # Put available (watchable now) items first, greyed-out caught-up/upcoming series at the end!
        available_cw = [x for x in cw_enriched if x.get("available", True)]
        unavailable_cw = [x for x in cw_enriched if not x.get("available", True)]
        cw = available_cw + unavailable_cw

        cw_series = [x for x in cw if x.get("media_type") == "series"]
        cw_movies = [x for x in cw if x.get("media_type") == "movie"]
        cw_memories = [x for x in cw if x.get("media_type") == "memory"]

        rec_bundle = build_home_recommendations(store=store, limit=12)
        return {
            "continue_watching": cw,
            "continue_watching_series": cw_series,
            "continue_watching_movies": cw_movies,
            "continue_watching_memories": cw_memories,
            "recommendations": rec_bundle["recommendations"],
            "trending_movies": rec_bundle["trending_movies"],
            "trending_series": rec_bundle["trending_series"],
            "has_tmdb_key": rec_bundle["has_tmdb_key"],
            "recommendation_source": rec_bundle["recommendation_source"],
            "history_stats": store.stats(),
        }

    @app.post("/api/history/dismiss")
    def api_history_dismiss(req: DismissHistoryRequest) -> Dict[str, Any]:
        store.dismiss_item(
            imdb_id=req.imdb_id,
            media_type=req.media_type,
            season=req.season,
            episode=req.episode,
        )
        return {"ok": True}

    @app.post("/api/stremio/sync")
    def api_stremio_sync(req: StremioSyncRequest) -> Dict[str, Any]:
        try:
            summary = sync_stremio_to_store(
                store=store,
                auth_key=req.auth_key or None,
                email=req.email or None,
                password=req.password or None,
            )
            clear_recommendation_cache()
            return summary
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/stremio/import-json")
    def api_stremio_import_json(req: StremioJsonImportRequest) -> Dict[str, Any]:
        try:
            summary = import_stremio_json_to_store(store=store, data=req.data)
            clear_recommendation_cache()
            return summary
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.post("/api/stremio/link/create")
    def api_stremio_link_create() -> Dict[str, Any]:
        try:
            return create_stremio_link()
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"שגיאה ביצירת קישור Stremio: {exc}") from exc

    @app.post("/api/stremio/link/poll")
    def api_stremio_link_poll(req: StremioLinkPollRequest) -> Dict[str, Any]:
        try:
            auth_key = read_stremio_link(req.code)
            if not auth_key:
                return {"linked": False}
            summary = sync_stremio_to_store(store=store, auth_key=auth_key)
            clear_recommendation_cache()
            return {"linked": True, **summary}
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/settings")
    def api_get_settings() -> Dict[str, Any]:
        import os

        stored_key = store.get_setting("tmdb_api_key").strip()
        env_key = os.getenv("TMDB_API_KEY", "").strip()
        ambeo_ip = store.get_setting("ambeo_ip").strip() or cfg.ambeo_ip
        webhook_url = store.get_setting("notify_webhook_url").strip() or cfg.notify_webhook_url
        return {
            "has_tmdb_key": bool(stored_key or env_key),
            "tmdb_source": "saved" if stored_key else ("env" if env_key else "none"),
            "ambeo_ip": ambeo_ip,
            "notify_webhook_url": webhook_url,
            "storage": lm.get_storage_status(),
            "history_stats": store.stats(),
        }

    @app.post("/api/settings")
    def api_update_settings(req: SettingsUpdateRequest) -> Dict[str, Any]:
        if req.tmdb_api_key is not None:
            key = req.tmdb_api_key.strip()
            if key:
                if not validate_tmdb_key(key):
                    raise HTTPException(
                        status_code=400,
                        detail="מפתח ה-TMDB לא תקין (ודא שהעתקת API Key v3 או Read Access Token תקין מ-themoviedb.org).",
                    )
            store.set_setting("tmdb_api_key", key)
            clear_recommendation_cache()
            web_logger.info("TMDB API key updated (configured=%s)", bool(key))

        if req.ambeo_ip is not None:
            store.set_setting("ambeo_ip", req.ambeo_ip.strip())
        if req.notify_webhook_url is not None:
            store.set_setting("notify_webhook_url", req.notify_webhook_url.strip())

        return {
            "ok": True,
            "has_tmdb_key": bool(store.get_setting("tmdb_api_key").strip()),
            "ambeo_ip": store.get_setting("ambeo_ip").strip() or cfg.ambeo_ip,
            "notify_webhook_url": store.get_setting("notify_webhook_url").strip() or cfg.notify_webhook_url,
        }

    # --- Section 6: eARC Diagnostics & Tiered Soft-Reset ---

    def _effective_ambeo_ip() -> str:
        return store.get_setting("ambeo_ip").strip() or cfg.ambeo_ip

    @app.get("/api/earc/diagnose")
    def api_earc_diagnose(dry_run: bool = Query(False)) -> Dict[str, Any]:
        ambeo_ip = _effective_ambeo_ip()
        if dry_run:
            return diagnose_earc_health(
                tv_ip=cfg.tv_ip,
                ambeo_ip=ambeo_ip,
                tv_rest_probe=lambda ip: ProbeResult("tv_rest", True, 0.1, {"dry_run": True, "ip": ip, "is_awake": True}),
                tv_dlna_probe=lambda ip: ProbeResult("tv_dlna_audio", True, 0.1, {"dry_run": True, "port_9197": "simulated"}),
                ambeo_probe=lambda ip: ProbeResult("ambeo_soundbar", True, 0.1, {"dry_run": True, "configured": bool(ip), "is_earc_input": True}),
            )
        return diagnose_earc_health(tv_ip=cfg.tv_ip, ambeo_ip=ambeo_ip)

    @app.post("/api/earc/soft-reset")
    def api_earc_soft_reset(req: EarcSoftResetRequest = EarcSoftResetRequest()) -> Dict[str, Any]:
        ambeo_ip = _effective_ambeo_ip()
        if req.dry_run:
            dry_diag = lambda: diagnose_earc_health(
                tv_ip=cfg.tv_ip,
                ambeo_ip=ambeo_ip,
                tv_rest_probe=lambda ip: ProbeResult("tv_rest", True, 0.1, {"dry_run": True, "ip": ip, "is_awake": True}),
                tv_dlna_probe=lambda ip: ProbeResult("tv_dlna_audio", True, 0.1, {"dry_run": True, "port_9197": "simulated"}),
                ambeo_probe=lambda ip: ProbeResult("ambeo_soundbar", True, 0.1, {"dry_run": True, "configured": bool(ip), "is_earc_input": True}),
            )
            return perform_earc_soft_reset(
                tv_ip=cfg.tv_ip,
                ambeo_ip=ambeo_ip,
                strategy=req.strategy,
                token_file=cfg.tv_token_file,
                hold_seconds=req.hold_seconds,
                dry_run=True,
                diagnose_fn=dry_diag,
            )
        return perform_earc_soft_reset(
            tv_ip=cfg.tv_ip,
            ambeo_ip=ambeo_ip,
            strategy=req.strategy,
            token_file=cfg.tv_token_file,
            hold_seconds=req.hold_seconds,
            dry_run=False,
        )

    @app.post("/api/earc/ambeo-restart")
    def api_earc_ambeo_restart(req: AmbeoActionRequest = AmbeoActionRequest()) -> Dict[str, Any]:
        ambeo_ip = _effective_ambeo_ip()
        if not ambeo_ip:
            raise HTTPException(status_code=400, detail="כתובת ה-IP של ה-AMBEO Soundbar לא מוגדרת בהגדרות.")
        if req.dry_run:
            return {"ok": True, "dry_run": True, "ip": ambeo_ip, "action": "restart"}
        try:
            return restart_ambeo_soundbar(ambeo_ip=ambeo_ip)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"AMBEO restart failed: {exc}") from exc

    @app.get("/api/earc/ambeo-calibration")
    def api_earc_ambeo_calibration_status() -> Dict[str, Any]:
        ambeo_ip = _effective_ambeo_ip()
        if not ambeo_ip:
            return {"configured": False, "status": "unconfigured", "progress": 0}
        try:
            return get_ambeo_calibration_status(ambeo_ip=ambeo_ip)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"AMBEO calibration query failed: {exc}") from exc

    @app.get("/api/earc/watchdog")
    def api_earc_watchdog_status() -> Dict[str, Any]:
        return earc_watchdog.get_status()

    @app.post("/api/earc/ambeo-calibration")
    def api_earc_ambeo_calibration_control(req: AmbeoCalibrationRequest = AmbeoCalibrationRequest()) -> Dict[str, Any]:
        ambeo_ip = _effective_ambeo_ip()
        if not ambeo_ip:
            raise HTTPException(status_code=400, detail="כתובת ה-IP של ה-AMBEO Soundbar לא מוגדרת בהגדרות.")
        act = req.action.strip().lower()
        if act not in ("start", "stop"):
            raise HTTPException(status_code=400, detail="action must be 'start' or 'stop'")
        if req.dry_run:
            return {"ok": True, "dry_run": True, "ip": ambeo_ip, "action": act}
        try:
            return control_ambeo_calibration(ambeo_ip=ambeo_ip, action=act)
        except Exception as exc:
            raise HTTPException(status_code=502, detail=f"AMBEO calibration '{act}' failed: {exc}") from exc

    # --- Section 7 & 4c: Local Media Index, Mapped Storage & Seek Thumbnails ---

    @app.get("/api/local/storage")
    def api_local_storage() -> Dict[str, Any]:
        return lm.get_storage_status()

    @app.post("/api/local/folders")
    def api_local_folders(req: LocalFoldersRequest) -> Dict[str, Any]:
        updated = lm.set_mapped_dirs(movies_dir=req.movies_dir, series_dir=req.series_dir)
        return {"ok": True, "folders": updated, "storage": lm.get_storage_status()}

    @app.post("/api/local/scan")
    def api_local_scan(req: LocalScanRequest = LocalScanRequest()) -> Dict[str, Any]:
        summary = lm.scan_mapped_folders(force_revalidate=req.force)
        return {"ok": True, "summary": summary, "storage": lm.get_storage_status()}

    @app.get("/api/local/library")
    def api_local_library(type: Optional[str] = Query(None, pattern="^(movie|series)$")) -> Dict[str, Any]:
        items = lm.list_indexed(media_type=type)
        return {"count": len(items), "items": items, "storage": lm.get_storage_status()}

    @app.delete("/api/local/library/{media_id}")
    def api_local_delete(media_id: int, delete_from_disk: bool = Query(False)) -> Dict[str, Any]:
        ok = lm.delete_indexed_file(media_id, delete_from_disk=delete_from_disk)
        if not ok:
            raise HTTPException(status_code=404, detail="Local media entry not found")
        return {"ok": True, "media_id": media_id, "deleted_from_disk": delete_from_disk}

    @app.get("/api/local/thumbs/{media_id}.jpg")
    def api_local_thumb_jpg(media_id: int) -> FileResponse:
        jpg = lm.thumbs_dir / f"media_{media_id}.jpg"
        if not jpg.is_file():
            raise HTTPException(status_code=404, detail="Thumbnail sprite sheet not found")
        return FileResponse(str(jpg), media_type="image/jpeg")

    @app.get("/api/local/thumbs/{media_id}")
    def api_local_thumb_meta(media_id: int) -> Dict[str, Any]:
        meta_path = lm.thumbs_dir / f"media_{media_id}.json"
        if not meta_path.is_file():
            raise HTTPException(status_code=404, detail="Thumbnail metadata not found")
        data = json.loads(meta_path.read_text(encoding="utf-8"))
        data["image_url"] = f"/api/local/thumbs/{media_id}.jpg"
        return data

    # --- Family Memories Index & Playback ---

    @app.get("/api/memories")
    def api_memories_list(
        q: str = Query(""),
        year: Optional[int] = Query(None),
        location: str = Query(""),
        category: str = Query(""),
        collection: str = Query(""),
        include_raw: bool = Query(False),
    ) -> Dict[str, Any]:
        return mem.query(
            q=q,
            year=year,
            location=location,
            category=category,
            collection=collection,
            include_raw=include_raw,
        )

    @app.post("/api/memories/reindex")
    def api_memories_reindex(req: MemoriesReindexRequest = MemoriesReindexRequest()) -> Dict[str, Any]:
        try:
            summary = mem.scan_and_index(
                generate_thumbs=req.generate_thumbs,
                force_reprobe=req.force,
            )
            return {"ok": True, "summary": summary}
        except FileNotFoundError as exc:
            raise HTTPException(status_code=404, detail=str(exc)) from exc
        except Exception as exc:
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @app.patch("/api/memories/{memory_id}")
    def api_memories_update(memory_id: str, req: MemoryUpdateRequest) -> Dict[str, Any]:
        patch = req.model_dump(exclude_none=True)
        updated = mem.update_item(memory_id, patch)
        if updated is None:
            raise HTTPException(status_code=404, detail="Memory item not found")
        return {"ok": True, "item": updated}

    @app.post("/api/memories/{memory_id}/play")
    def api_memories_play(
        memory_id: str,
        resume_from_sec: Optional[float] = Query(None, ge=0.0),
        from_start: bool = Query(False),
    ) -> Dict[str, Any]:
        item = mem.get_item(memory_id)
        if item is None:
            raise HTTPException(status_code=404, detail="Memory item not found")
        file_path = str(item.get("file_path") or "")
        if not Path(file_path).is_file():
            raise HTTPException(status_code=404, detail=f"Memory file missing on disk: {file_path}")
        try:
            dur_min = max(1.0, float(item.get("duration_sec") or 0.0) / 60.0)
            return pm.start_playback(
                title=str(item.get("title") or item.get("filename") or "Memory"),
                imdb_id=f"mem_{memory_id}",
                candidates=[],
                year=str(item.get("year") or ""),
                poster=str(item.get("thumb_url") or ""),
                media_type="memory",
                runtime_minutes=dur_min,
                subtitle_mode="none",
                resume_from_sec=resume_from_sec,
                from_start=from_start,
                direct_local_file=file_path,
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.get("/api/memories/thumb/{memory_id}.jpg")
    def api_memories_thumb(memory_id: str) -> FileResponse:
        thumb = mem.ensure_thumbnail(memory_id)
        if thumb is None or not thumb.is_file():
            raise HTTPException(status_code=404, detail="Memory thumbnail not found")
        return FileResponse(
            str(thumb),
            media_type="image/jpeg",
            headers={"Cache-Control": "public, max-age=86400"},
        )

    # --- Section 7 & 2c: Pre-Download to Server ---

    @app.get("/api/downloads")
    def api_downloads_list() -> Dict[str, Any]:
        return {"jobs": dm.list_jobs(), "storage": lm.get_storage_status()}

    @app.post("/api/downloads")
    def api_downloads_start(req: DownloadRequest) -> Dict[str, Any]:
        try:
            return dm.start_download(
                title=req.title,
                imdb_id=req.imdb_id,
                candidates=req.candidates,
                media_type=req.media_type,
                year=req.year,
                poster=req.poster,
                season=req.season,
                episode=req.episode,
                runtime_minutes=req.runtime_minutes,
                max_size_gb=req.max_size_gb,
                fit_free_space=req.fit_free_space,
            )
        except Exception as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @app.delete("/api/downloads/{job_id}")
    def api_downloads_cancel(job_id: str) -> Dict[str, Any]:
        res = dm.cancel_download(job_id)
        if not res.get("ok"):
            raise HTTPException(status_code=404, detail=res.get("error", "Job not found"))
        return res

    @app.get("/api/downloads/events")
    async def api_downloads_events() -> StreamingResponse:
        sub_q = dm.subscribe()

        async def _dl_event_generator():
            try:
                while True:
                    try:
                        payload = await asyncio.to_thread(sub_q.get, True, 20.0)
                        yield f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"
                    except queue.Empty:
                        yield ": keepalive\n\n"
            except asyncio.CancelledError:
                pass
            finally:
                dm.unsubscribe(sub_q)

        return StreamingResponse(
            _dl_event_generator(),
            media_type="text/event-stream",
            headers={
                "Cache-Control": "no-cache",
                "Connection": "keep-alive",
                "X-Accel-Buffering": "no",
            },
        )

    @app.get("/api/logs")
    def api_logs(
        lines: int = Query(150, ge=10, le=1000),
        download: bool = Query(False),
    ):
        recent = read_recent_logs(lines=lines)
        if download:
            return PlainTextResponse(
                "\n".join(recent) + "\n",
                headers={"Content-Disposition": 'attachment; filename="smart_media.log"'},
            )
        return {
            "log_file": str(get_log_file_path()),
            "count": len(recent),
            "lines": recent,
        }

    # Mount MCP Server (Streamable HTTP /mcp + Legacy SSE /mcp/sse & /mcp/messages)
    mount_mcp_routes(app, cfg=cfg, store=store, pm=pm, local_media=lm, download_manager=dm)

    return app


app = create_app(start_watchdog=True)
