"""Model Context Protocol (MCP) Server for smart-media.

Exposes smart-media's 4K HDR10/HDR10+ P2P TV streaming engine to AI agents
(such as the home assistant-bot, Antigravity, Claude, or Gemini MCP clients).

Supports three transports sharing the exact same live PlaybackManager & HistoryStore:
1. Streamable HTTP MCP (2025-03-26 / 2024-11-05): POST /mcp (mounted in web_app.py)
2. Legacy HTTP+SSE MCP: GET /mcp/sse + POST /mcp/messages (mounted in web_app.py)
3. Stdio MCP CLI proxy: `python mcp_server.py` (forwards JSON-RPC to SMART_MEDIA_URL/mcp)
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import urllib.error
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional, Tuple

try:
    import anyio
    from fastapi import FastAPI, Request, Response
    from fastapi.responses import JSONResponse, StreamingResponse
except ImportError:  # pragma: no cover - allows standalone stdio proxy without FastAPI
    anyio = None  # type: ignore[assignment]
    FastAPI = Any  # type: ignore[assignment,misc]
    Request = Any  # type: ignore[assignment,misc]
    Response = Any  # type: ignore[assignment,misc]
    JSONResponse = Any  # type: ignore[assignment,misc]
    StreamingResponse = Any  # type: ignore[assignment,misc]

from app_logger import get_logger
from config import Config
from download_manager import DownloadManager
from earc_diagnostics import ProbeResult, diagnose_earc_health, perform_earc_soft_reset
from history_store import HistoryStore, extract_release_group
from local_media import LocalMediaIndex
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
from quality_scorer import TorrentCandidate, rank_candidates, score_candidate
from recommendations import build_home_recommendations
from subtitles import fetch_all_subtitles, fetch_opensubtitles_v3
from tv_control import get_tv_info, power_off_tv, soft_reboot_tv, wake_on_lan

mcp_logger = get_logger("mcp")

SUPPORTED_PROTOCOL_VERSIONS = ("2025-03-26", "2024-11-05")
SERVER_INFO = {
    "name": "smart-media",
    "version": "1.0.0",
}


# ---------------------------------------------------------------------------
# Tool JSON Schema Definitions
# ---------------------------------------------------------------------------

MCP_TOOLS: List[Dict[str, Any]] = [
    {
        "name": "search_media",
        "description": (
            "Search movies and TV series by title (typo-tolerant; supports English and Hebrew "
            "queries via Cinemeta + IMDb + optional TMDB). Returns IMDb IDs, titles, years, "
            "and media types."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Movie or series name to search for."},
                "media_type": {
                    "type": "string",
                    "enum": ["all", "movie", "series"],
                    "default": "all",
                    "description": "Filter by 'movie', 'series', or 'all' (default).",
                },
                "limit": {"type": "integer", "minimum": 1, "maximum": 20, "default": 8},
            },
            "required": ["query"],
        },
    },
    {
        "name": "get_continue_watching",
        "description": (
            "Get the household's Continue Watching list (including synced Stremio history), "
            "enriched with next episode availability, caught-up status, release dates, and "
            "saved playback positions."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "include_caught_up": {
                    "type": "boolean",
                    "default": False,
                    "description": "Whether to include series with no new aired episodes yet.",
                }
            },
        },
    },
    {
        "name": "get_recommendations",
        "description": (
            "Get personalized movie/series recommendations based on watch history (TMDB/Cinemeta) "
            "plus currently trending movies."
        ),
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "get_series_episodes",
        "description": (
            "Get metadata, IMDb rating, description, available seasons, and episode list "
            "(with titles, release dates, and aired status) for a TV series by IMDb ID."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "imdb_id": {"type": "string", "description": "IMDb ID starting with 'tt' (e.g. 'tt9288030')."},
                "season": {
                    "type": "integer",
                    "minimum": 1,
                    "description": "Optional season number to filter episodes.",
                },
            },
            "required": ["imdb_id"],
        },
    },
    {
        "name": "play_on_tv",
        "description": (
            "Find and start streaming a movie or TV episode directly on the living-room "
            "Samsung QE65Q80T TV in the best compatible quality (4K HDR10/HDR10+, Direct Play "
            "or Audio-Only Remux, zero video transcoding) with automatic 3-way parallel torrent "
            "Fail-Fast, Hebrew subtitles, auto Wake-on-LAN, and smart resume. "
            "Pass either `imdb_id` or `query` (e.g. query='Inception' or query='Reacher', season=1, episode=5). "
            "For a series without explicit season/episode, automatically picks the next/current "
            "Continue Watching episode (or S01E01)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Title to search & play if imdb_id is not provided."},
                "imdb_id": {"type": "string", "description": "Exact IMDb ID (e.g. 'tt1375666')."},
                "media_type": {
                    "type": "string",
                    "enum": ["auto", "movie", "series"],
                    "default": "auto",
                },
                "season": {"type": "integer", "minimum": 1},
                "episode": {"type": "integer", "minimum": 1},
                "resume": {
                    "type": "boolean",
                    "default": True,
                    "description": "Resume from saved position if available (default true).",
                },
                "resolution": {
                    "type": "string",
                    "enum": ["any", "2160p", "1080p"],
                    "default": "any",
                    "description": "Optional resolution filter.",
                },
                "direct_play_only": {
                    "type": "boolean",
                    "default": False,
                    "description": "If true, only try torrents that require no audio remux.",
                },
                "subtitle_mode": {
                    "type": "string",
                    "enum": ["auto", "none"],
                    "default": "auto",
                    "description": "'auto' downloads best Hebrew subtitles; 'none' plays without subtitles.",
                },
            },
        },
    },
    {
        "name": "get_tv_status",
        "description": (
            "Get current Samsung QE65Q80T TV status, TorrServer P2P engine health, active playback "
            "state (playing/paused/prebuffering/idle/error), current title, time position, audio mode, "
            "subtitles, and live download telemetry."
        ),
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "control_tv_playback",
        "description": (
            "Control active TV playback: play (resume), pause, stop (cleans NUC RAM & saves position), "
            "or seek (provide `delta` seconds like +30 / -30, or absolute `seconds`)."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["play", "pause", "stop", "seek"],
                },
                "delta": {
                    "type": "number",
                    "description": "Relative seek offset in seconds (e.g. 60 or -30). Used when action='seek'.",
                },
                "seconds": {
                    "type": "number",
                    "minimum": 0,
                    "description": "Absolute target timestamp in seconds. Used when action='seek'.",
                },
            },
            "required": ["action"],
        },
    },
    {
        "name": "set_subtitles",
        "description": (
            "Hot-swap subtitles, turn subtitles Off, adjust +/- timing sync offset, or run "
            "FFmpeg audio-to-subtitle auto-sync during active TV playback."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "language": {
                    "type": "string",
                    "enum": ["heb", "eng", "none"],
                    "description": "Select 'heb', 'eng', or 'none' (Off). Omit if only adjusting sync offset.",
                },
                "index": {
                    "type": "integer",
                    "minimum": 0,
                    "default": 0,
                    "description": "0-based subtitle version index within that language (0 = top ranked).",
                },
                "offset_sec": {
                    "type": "number",
                    "description": "Absolute subtitle sync offset in seconds (+delays later, -advances earlier).",
                },
                "offset_delta": {
                    "type": "number",
                    "description": "Relative subtitle sync shift in seconds (e.g. +0.5 or -1.0).",
                },
                "auto_sync": {
                    "type": "boolean",
                    "default": False,
                    "description": "If true, analyze live audio speech and automatically align subtitles.",
                },
            },
        },
    },
    {
        "name": "tv_power",
        "description": (
            "Power control for the Samsung QE65Q80T TV: 'wake' turns TV on via Wake-on-LAN, "
            "'power_off' stops playback and turns the TV off cleanly, 'soft_reboot' performs a "
            "3.5s KEY_POWER hold to reset Tizen & HDMI-eARC audio."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "action": {
                    "type": "string",
                    "enum": ["wake", "power_off", "soft_reboot"],
                }
            },
            "required": ["action"],
        },
    },
    {
        "name": "diagnose_earc",
        "description": (
            "Diagnose HDMI-eARC audio health between Samsung QE65Q80T TV and Sennheiser Ambeo Soundbar, "
            "or perform a tiered eARC Soft Reset (`audio_toggle` first, then `soft_reboot`). "
            "Supports `dry_run=true` for safe testing without sending commands to hardware."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "soft_reset": {
                    "type": "boolean",
                    "default": False,
                    "description": "If true, execute tiered Soft Reset after diagnosing. Default false (passive diagnose only).",
                },
                "strategy": {
                    "type": "string",
                    "enum": ["auto", "audio_toggle", "soft_reboot"],
                    "default": "auto",
                },
                "dry_run": {
                    "type": "boolean",
                    "default": False,
                    "description": "If true, simulate diagnostics/reset without contacting physical TV/soundbar.",
                },
            },
        },
    },
    {
        "name": "download_to_server",
        "description": (
            "Pre-download a movie or TV episode directly to the NUC's mapped local storage so it can be "
            "played later instantly with zero buffering. Automatically checks local library first and cancels "
            "P2P if a valid Q80T-compatible copy already exists."
        ),
        "inputSchema": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Title to search & download if imdb_id is omitted."},
                "imdb_id": {"type": "string", "description": "Exact IMDb ID (e.g. 'tt1375666')."},
                "media_type": {"type": "string", "enum": ["auto", "movie", "series"], "default": "auto"},
                "season": {"type": "integer", "minimum": 1},
                "episode": {"type": "integer", "minimum": 1},
                "resolution": {"type": "string", "enum": ["any", "2160p", "1080p"], "default": "any"},
                "max_size_gb": {
                    "type": "number",
                    "minimum": 0.5,
                    "description": "Optional maximum file size in GB (e.g. 12.0 to pick a smaller release that fits on disk).",
                },
                "fit_free_space": {
                    "type": "boolean",
                    "default": False,
                    "description": "If true, automatically filter to the highest-quality release that fits in current free disk space (leaving the 10 GB safety reserve).",
                },
            },
        },
    },
    {
        "name": "get_downloads",
        "description": "List active and recent background server pre-downloads with progress %, MB/s, ETA, and disk space.",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "cancel_download",
        "description": "Cancel an active background pre-download job by `job_id` (cleans TorrServer RAM and partial `.part` file), or remove a finished/failed job from the downloads list.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "job_id": {"type": "string", "description": "The download job ID returned by `download_to_server` or `get_downloads`."}
            },
            "required": ["job_id"],
        },
    },
    {
        "name": "list_local_library",
        "description": "List validated, Samsung QE65Q80T-ready movies and episodes stored locally on the NUC/external HDD.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "media_type": {"type": "string", "enum": ["all", "movie", "series"], "default": "all"},
            },
        },
    },
]

MCP_RESOURCES: List[Dict[str, Any]] = [
    {
        "uri": "smartmedia://status",
        "name": "TV & Playback Status",
        "description": "Live status of Samsung QE65Q80T TV, TorrServer P2P engine, and active stream.",
        "mimeType": "application/json",
    },
    {
        "uri": "smartmedia://continue-watching",
        "name": "Continue Watching List",
        "description": "Household Continue Watching list with availability and release dates.",
        "mimeType": "application/json",
    },
]


# ---------------------------------------------------------------------------
# Core MCP Dispatcher (bound to live Config, HistoryStore, PlaybackManager)
# ---------------------------------------------------------------------------

class SmartMediaMCP:
    """JSON-RPC 2.0 MCP handler wired directly to the live smart-media backend."""

    def __init__(
        self,
        cfg: Config,
        store: HistoryStore,
        pm: PlaybackManager,
        local_media: Optional[LocalMediaIndex] = None,
        download_manager: Optional[DownloadManager] = None,
    ) -> None:
        self.cfg = cfg
        self.store = store
        self.pm = pm
        self.local_media = local_media or pm.local_media
        self.download_manager = download_manager

    # -- Helper: Continue Watching enrichment (mirrors /api/home) -----------
    def _get_enriched_continue_watching(self, include_caught_up: bool = True) -> List[Dict[str, Any]]:
        cw_raw = self.store.get_continue_watching(limit=24)

        def _enrich(item: Dict[str, Any]) -> Dict[str, Any]:
            out = dict(item)
            iid = str(item.get("imdb_id") or "")
            mtype = str(item.get("media_type") or "movie")
            raw_meta = fetch_cinemeta_raw_meta(iid, media_type=mtype, timeout=5.0)
            if mtype == "series":
                watched_s = item.get("watched_season") if item.get("is_next_episode") else item.get("season")
                watched_e = item.get("watched_episode") if item.get("is_next_episode") else item.get("episode")
                st = resolve_series_episode_status(
                    raw_meta,
                    current_season=watched_s,
                    current_episode=watched_e,
                    is_completed=bool(item.get("is_next_episode")),
                )
                out["season"] = st["season"]
                out["episode"] = st["episode"]
                out["available"] = st["available"]
                out["caught_up"] = st["caught_up"]
                out["upcoming"] = st["upcoming"]
                out["release_date"] = st["release_date"]
                out["episode_title"] = st["episode_title"]
            else:
                out["available"] = True
                out["caught_up"] = False
                out["upcoming"] = False
                out["release_date"] = format_release_date(
                    str((raw_meta or {}).get("released") or "")
                )
                out["episode_title"] = ""
            return out

        if cw_raw:
            with ThreadPoolExecutor(max_workers=6) as pool:
                cw = list(pool.map(_enrich, cw_raw))
            cw = [x for x in cw if x.get("available", True)] + [x for x in cw if not x.get("available", True)]
        else:
            cw = []

        if not include_caught_up:
            cw = [x for x in cw if x.get("available", True)]
        return cw

    # -- Tool Implementations -----------------------------------------------
    def _tool_search_media(self, args: Dict[str, Any]) -> Dict[str, Any]:
        query = str(args.get("query") or "").strip()
        if not query:
            raise ValueError("Missing required parameter 'query'.")
        media_type = str(args.get("media_type") or "all").lower()
        limit = max(1, min(20, int(args.get("limit") or 8)))
        tmdb_key = self.store.get_setting("tmdb_api_key").strip()

        results = []
        if media_type in ("movie", "series"):
            titles = search_titles(query, media_type=media_type, limit=limit, tmdb_api_key=tmdb_key)
            results = titles
        else:
            half = max(3, (limit + 1) // 2)
            with ThreadPoolExecutor(max_workers=2) as pool:
                f_m = pool.submit(search_titles, query, "movie", half, 8.0, tmdb_key)
                f_s = pool.submit(search_titles, query, "series", half, 8.0, tmdb_key)
                movies = f_m.result()
                series = f_s.result()
            seen = set()
            # Interleave top movies and series
            for pair in range(max(len(movies), len(series))):
                for lst in (movies, series):
                    if pair < len(lst) and lst[pair].imdb_id not in seen:
                        seen.add(lst[pair].imdb_id)
                        results.append(lst[pair])
            results = results[:limit]

        return {
            "query": query,
            "count": len(results),
            "results": [
                {
                    "imdb_id": t.imdb_id,
                    "name": t.name,
                    "year": t.year,
                    "media_type": t.media_type,
                    "runtime_minutes": t.runtime_minutes,
                }
                for t in results
            ],
        }

    def _tool_get_continue_watching(self, args: Dict[str, Any]) -> Dict[str, Any]:
        include_caught_up = bool(args.get("include_caught_up", False))
        items = self._get_enriched_continue_watching(include_caught_up=include_caught_up)
        return {
            "count": len(items),
            "items": [
                {
                    "imdb_id": it.get("imdb_id"),
                    "title": it.get("title"),
                    "media_type": it.get("media_type"),
                    "season": it.get("season"),
                    "episode": it.get("episode"),
                    "episode_title": it.get("episode_title") or "",
                    "release_date": it.get("release_date") or "",
                    "available": it.get("available", True),
                    "caught_up": it.get("caught_up", False),
                    "upcoming": it.get("upcoming", False),
                    "progress_pct": it.get("progress_pct", 0),
                    "position_sec": it.get("position_sec", 0),
                    "is_next_episode": it.get("is_next_episode", False),
                }
                for it in items
            ],
        }

    def _tool_get_recommendations(self, _args: Dict[str, Any]) -> Dict[str, Any]:
        tmdb_key = self.store.get_setting("tmdb_api_key").strip()
        rec_data = build_home_recommendations(self.store, tmdb_api_key=tmdb_key)
        return {
            "source": rec_data.get("source"),
            "recommendations": rec_data.get("recommendations", [])[:12],
            "trending_movies": rec_data.get("trending_movies", [])[:10],
        }

    def _tool_get_series_episodes(self, args: Dict[str, Any]) -> Dict[str, Any]:
        imdb_id = str(args.get("imdb_id") or "").strip()
        if not imdb_id:
            raise ValueError("Missing required parameter 'imdb_id'.")
        season_filter = args.get("season")
        raw_meta = fetch_cinemeta_raw_meta(imdb_id, media_type="series", timeout=8.0)
        if not isinstance(raw_meta, dict):
            raise ValueError(f"Could not load series metadata for '{imdb_id}'.")
        catalog = build_series_episode_catalog(raw_meta)
        eps_by_s = catalog["episodes_by_season"]
        if season_filter is not None:
            key = str(int(season_filter))
            eps_by_s = {key: eps_by_s.get(key, [])}
        return {
            "imdb_id": imdb_id,
            "name": str(raw_meta.get("name") or imdb_id),
            "year": str(raw_meta.get("releaseInfo") or raw_meta.get("year") or ""),
            "imdb_rating": str(raw_meta.get("imdbRating") or ""),
            "description": str(raw_meta.get("description") or ""),
            "seasons": catalog["seasons"],
            "episodes_by_season": eps_by_s,
        }

    def _tool_play_on_tv(self, args: Dict[str, Any]) -> Dict[str, Any]:
        imdb_id = str(args.get("imdb_id") or "").strip()
        query = str(args.get("query") or "").strip()
        req_type = str(args.get("media_type") or "auto").lower()
        season = int(args["season"]) if args.get("season") is not None else None
        episode = int(args["episode"]) if args.get("episode") is not None else None
        resume = bool(args.get("resume", True))
        resolution = str(args.get("resolution") or "any").lower()
        direct_play_only = bool(args.get("direct_play_only", False))
        subtitle_mode = str(args.get("subtitle_mode") or "auto").lower()

        if not imdb_id and not query:
            raise ValueError("Provide either 'imdb_id' or 'query'.")

        if season is not None or episode is not None:
            if req_type == "auto":
                req_type = "series"

        resolved_title = None
        if not imdb_id:
            tmdb_key = self.store.get_setting("tmdb_api_key").strip()
            if req_type in ("movie", "series"):
                hits = search_titles(query, media_type=req_type, limit=3, tmdb_api_key=tmdb_key)
            else:
                with ThreadPoolExecutor(max_workers=2) as pool:
                    fm = pool.submit(search_titles, query, "movie", 3, 8.0, tmdb_key)
                    fs = pool.submit(search_titles, query, "series", 3, 8.0, tmdb_key)
                    m_hits = fm.result()
                    s_hits = fs.result()
                # Prefer exact case-insensitive name match across movies & series
                q_low = query.lower()
                exact = [t for t in (m_hits + s_hits) if t.name.lower() == q_low]
                hits = exact or (m_hits[:1] + s_hits[:1] + m_hits[1:] + s_hits[1:])
            if not hits:
                raise ValueError(f"No movie or series found for query '{query}'.")
            resolved_title = hits[0]
            imdb_id = resolved_title.imdb_id
            media_type = resolved_title.media_type
        else:
            if req_type in ("movie", "series"):
                media_type = req_type
            else:
                # Auto-detect movie vs series from Cinemeta
                if get_title_metadata(imdb_id, media_type="movie", timeout=6.0):
                    media_type = "movie"
                elif get_title_metadata(imdb_id, media_type="series", timeout=6.0):
                    media_type = "series"
                else:
                    media_type = "movie"

        meta = get_title_metadata(imdb_id, media_type=media_type) or resolved_title
        title_name = meta.name if meta else (query or imdb_id)
        year = meta.year if meta else ""
        poster = meta.poster if meta else ""
        runtime_minutes = meta.runtime_minutes if meta else (45.0 if media_type == "series" else 120.0)

        # Smart Continue Watching season/episode resolution when user just says "play Reacher"
        if media_type == "series" and (season is None or episode is None):
            cw_items = self._get_enriched_continue_watching(include_caught_up=True)
            cw_match = next((x for x in cw_items if x.get("imdb_id") == imdb_id), None)
            if cw_match and cw_match.get("season") and cw_match.get("episode"):
                if not cw_match.get("available", True) and cw_match.get("upcoming"):
                    raise ValueError(
                        f"{title_name} S{int(cw_match['season']):02d}E{int(cw_match['episode']):02d} "
                        f"has not aired yet (release date: {cw_match.get('release_date') or 'TBA'})."
                    )
                season = season or int(cw_match["season"])
                episode = episode or int(cw_match["episode"])
            else:
                season = season or 1
                episode = episode or 1

        # Fast-path 1: Already exists locally on disk -> play immediately without hitting Torrentio!
        local_hit = (
            self.local_media.find_local_media(
                imdb_id=imdb_id,
                title=title_name,
                media_type=media_type,
                season=season,
                episode=episode,
                scan_if_missing=True,
            )
            if self.local_media is not None
            else None
        )
        active_dl = (
            self.download_manager.find_active_download(
                imdb_id=imdb_id,
                media_type=media_type,
                season=season,
                episode=episode,
            )
            if self.download_manager is not None
            else None
        )

        resume_from_sec = 0.0
        if resume:
            saved = self.store.get_item_progress(
                imdb_id=imdb_id,
                media_type=media_type,
                season=season,
                episode=episode,
            )
            if saved and not saved.get("completed") and float(saved.get("position_sec") or 0.0) >= 45.0:
                resume_from_sec = float(saved["position_sec"])

        if local_hit is not None or (active_dl is not None and active_dl.get("info_hash")):
            state = self.pm.start_playback(
                title=title_name,
                imdb_id=imdb_id,
                year=year,
                poster=poster,
                media_type=media_type,
                season=season,
                episode=episode,
                runtime_minutes=runtime_minutes,
                candidates=[],
                subtitle_mode=subtitle_mode,
                resume_from_sec=resume_from_sec,
            )
            return {
                "started": True,
                "session_id": state.get("session_id"),
                "status": state.get("status"),
                "source": "local_disk" if local_hit is not None else "active_download_swarm",
                "title": title_name,
                "imdb_id": imdb_id,
                "year": year,
                "media_type": media_type,
                "season": season,
                "episode": episode,
                "resume_from_sec": round(resume_from_sec, 1),
                "subtitle_mode": subtitle_mode,
                "local_media": local_hit,
                "active_download": active_dl,
                "web_ui_url": f"http://{self.cfg.advertised_host}:8088",
            }

        # Fetch and score torrents (Torrentio + TorrentsDB in parallel)
        candidates = fetch_all_torrent_streams(
            imdb_id,
            media_type=media_type,
            season=season,
            episode=episode,
            primary_fn=fetch_torrentio_streams,
            backup_fn=fetch_torrentsdb_streams,
        )
        if self.cfg.prowlarr_url and self.cfg.prowlarr_api_key and title_name:
            try:
                candidates.extend(
                    fetch_prowlarr_streams(
                        title_name,
                        base_url=self.cfg.prowlarr_url,
                        api_key=self.cfg.prowlarr_api_key,
                    )
                )
            except Exception:
                pass

        all_scored = rank_candidates(
            candidates,
            runtime_minutes=runtime_minutes,
            require_seeders=True,
            include_blocked=False,
        )

        # Apply persisted torrent_health scores + Continue Watching cached torrent preference
        preferred = self.store.get_preferred_torrent(
            imdb_id=imdb_id,
            media_type=media_type,
            season=season,
            episode=episode,
        )
        if preferred and preferred.get("exact") and preferred.get("torrent"):
            pref_ih = str(preferred["info_hash"]).lower()
            if pref_ih and not any(s.candidate.info_hash == pref_ih for s in all_scored):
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
                scored_saved = score_candidate(tc, runtime_minutes=runtime_minutes, require_seeders=False)
                if not scored_saved.blocked:
                    all_scored.insert(0, scored_saved)

        health_map = self.store.get_torrent_health_map([s.candidate.info_hash for s in all_scored])
        pref_hash = str((preferred or {}).get("info_hash") or "").lower()
        pref_group = str((preferred or {}).get("release_group") or "").lower()
        pref_exact = bool((preferred or {}).get("exact"))
        for s in all_scored:
            h = health_map.get(s.candidate.info_hash)
            if h and h["score_delta"] != 0.0:
                s.score = round(s.score + float(h["score_delta"]), 2)
            has_crash = bool(h and int(h.get("crash_count") or 0) > 0)
            if not has_crash:
                if pref_exact and pref_hash and s.candidate.info_hash == pref_hash:
                    s.score = round(s.score + 25.0, 2)
                elif pref_group and extract_release_group(s.candidate.title).lower() == pref_group:
                    s.score = round(s.score + 12.0, 2)
        all_scored.sort(key=lambda item: (item.score, item.candidate.seeders), reverse=True)

        # Optional filters
        filtered = list(all_scored)
        if resolution in ("2160p", "1080p"):
            filtered = [s for s in filtered if s.tags.resolution == resolution]
        if direct_play_only:
            filtered = [s for s in filtered if not s.tags.needs_audio_remux]
        if not filtered:
            raise ValueError(
                f"No playable Samsung Q80T streams found for {title_name}"
                + (f" S{season:02d}E{episode:02d}" if media_type == "series" and season and episode else "")
                + "."
            )

        resume_from_sec = 0.0
        if resume:
            saved = self.store.get_item_progress(
                imdb_id=imdb_id,
                media_type=media_type,
                season=season,
                episode=episode,
            )
            if saved and not saved.get("completed") and float(saved.get("position_sec") or 0.0) >= 45.0:
                resume_from_sec = float(saved["position_sec"])

        serialized = [
            {
                "title": s.candidate.title,
                "info_hash": s.candidate.info_hash,
                "file_idx": s.candidate.file_idx,
                "size_bytes": s.candidate.size_bytes,
                "size_gb": round(s.size_gb, 2),
                "seeders": s.candidate.seeders,
                "provider": s.candidate.provider,
                "raw_description": s.candidate.raw_description,
                "magnet": s.candidate.magnet,
                "score": s.score,
                "tags": {
                    "resolution": s.tags.resolution,
                    "hdr_formats": s.tags.hdr_formats,
                    "video_codec": s.tags.video_codec,
                    "audio_codec": s.tags.audio_codec,
                    "needs_audio_remux": s.tags.needs_audio_remux,
                },
            }
            for s in filtered[:30]
        ]

        state = self.pm.start_playback(
            title=title_name,
            imdb_id=imdb_id,
            year=year,
            poster=poster,
            media_type=media_type,
            season=season,
            episode=episode,
            runtime_minutes=runtime_minutes,
            candidates=serialized,
            subtitle_mode=subtitle_mode,
            prebuffer_mb=20.0,
            fail_fast_sec=14.0,
            auto_fallback=True,
            max_attempts=21,
            resume_from_sec=resume_from_sec,
        )

        top = serialized[0]
        return {
            "started": True,
            "session_id": state.get("session_id"),
            "status": state.get("status"),
            "title": title_name,
            "imdb_id": imdb_id,
            "year": year,
            "media_type": media_type,
            "season": season,
            "episode": episode,
            "resume_from_sec": round(resume_from_sec, 1),
            "subtitle_mode": subtitle_mode,
            "candidates_count": len(serialized),
            "top_candidate": {
                "title": top["title"],
                "score": top["score"],
                "resolution": top["tags"]["resolution"],
                "hdr": top["tags"]["hdr_formats"],
                "audio_codec": top["tags"]["audio_codec"],
                "size_gb": top["size_gb"],
                "seeders": top["seeders"],
            },
            "web_ui_url": f"http://{self.cfg.advertised_host}:8088",
        }

    def _tool_get_tv_status(self, _args: Dict[str, Any]) -> Dict[str, Any]:
        ts_ok = False
        ts_ver = ""
        try:
            ts_ver = self.pm.ts_client.ping()
            ts_ok = True
        except Exception:
            pass
        tv_ok = False
        tv_name = ""
        if self.cfg.tv_ip:
            try:
                info = get_tv_info(self.cfg.tv_ip, timeout=2.0)
                tv_ok = True
                tv_name = info.name
            except Exception:
                pass

        st = self.pm.get_state()
        return {
            "torrserver_online": ts_ok,
            "torrserver_version": ts_ver,
            "tv_online": tv_ok,
            "tv_name": tv_name or "Samsung QE65Q80T",
            "session_id": st.get("session_id"),
            "status": st.get("status"),
            "title": st.get("title"),
            "imdb_id": st.get("imdb_id"),
            "media_type": st.get("media_type"),
            "season": st.get("season"),
            "episode": st.get("episode"),
            "subtitle": st.get("subtitle"),
            "playback": st.get("playback"),
            "telemetry": st.get("telemetry"),
            "wave_telemetry": st.get("wave_telemetry"),
            "error": st.get("error"),
            "recent_logs": (st.get("logs") or [])[-6:],
        }

    def _tool_control_tv_playback(self, args: Dict[str, Any]) -> Dict[str, Any]:
        action = str(args.get("action") or "").lower()
        if action == "play":
            st = self.pm.remote_play()
        elif action == "pause":
            st = self.pm.remote_pause()
        elif action == "stop":
            st = self.pm.stop(notify_idle=True)
        elif action == "seek":
            if args.get("seconds") is not None:
                st = self.pm.remote_seek(seconds=float(args["seconds"]))
            elif args.get("delta") is not None:
                st = self.pm.remote_seek(delta=float(args["delta"]))
            else:
                raise ValueError("For action='seek', provide either 'seconds' or 'delta'.")
        else:
            raise ValueError(f"Unsupported action '{action}'. Use play, pause, stop, or seek.")

        return {
            "ok": True,
            "action": action,
            "status": st.get("status"),
            "playback": st.get("playback"),
        }

    def _tool_set_subtitles(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if bool(args.get("auto_sync")):
            res = self.pm.auto_sync_subtitles()
            return {k: v for k, v in res.items() if k != "state"}

        if args.get("offset_sec") is not None or args.get("offset_delta") is not None:
            new_st = self.pm.adjust_subtitle_offset(
                delta_sec=float(args["offset_delta"]) if args.get("offset_delta") is not None else None,
                offset_sec=float(args["offset_sec"]) if args.get("offset_sec") is not None else None,
            )
            return {"ok": True, "subtitle": new_st.get("subtitle")}

        lang = str(args.get("language") or "heb").lower()
        index = max(0, int(args.get("index") or 0))
        st = self.pm.get_state()
        imdb_id = str(st.get("imdb_id") or "")
        if st.get("status") not in ("playing", "paused", "seeking", "casting") or not imdb_id:
            raise ValueError("No active TV playback session to update subtitles on.")

        if lang == "none":
            new_st = self.pm.switch_subtitle(subtitle_mode="none")
            return {"ok": True, "language": "none", "subtitle": new_st.get("subtitle")}

        subs = fetch_all_subtitles(
            imdb_id=imdb_id,
            media_type=str(st.get("media_type") or "movie"),
            season=st.get("season"),
            episode=st.get("episode"),
            languages=(lang,),
        )
        if not subs:
            raise ValueError(f"No '{lang}' subtitles found for {st.get('title') or imdb_id}.")
        chosen = subs[min(index, len(subs) - 1)]
        new_st = self.pm.switch_subtitle(
            subtitle_mode="custom",
            subtitle_url=chosen.url,
            subtitle_name=chosen.release_name,
            subtitle_lang=lang,
        )
        return {
            "ok": True,
            "language": lang,
            "chosen": chosen.release_name,
            "available_count": len(subs),
            "subtitle": new_st.get("subtitle"),
        }

    def _tool_tv_power(self, args: Dict[str, Any]) -> Dict[str, Any]:
        action = str(args.get("action") or "").lower()
        if action == "wake":
            if not self.cfg.tv_mac:
                raise ValueError("TV MAC address is not configured.")
            wake_on_lan(self.cfg.tv_mac, tv_ip=self.cfg.tv_ip or None)
            return {"ok": True, "action": "wake", "tv_ip": self.cfg.tv_ip, "tv_mac": self.cfg.tv_mac}
        if action == "power_off":
            if not self.cfg.tv_ip:
                raise ValueError("TV IP address is not configured.")
            try:
                self.pm.stop(notify_idle=True)
            except Exception:
                pass
            return power_off_tv(self.cfg.tv_ip, port=self.cfg.tv_ws_port, token_file=self.cfg.tv_token_file)
        if action == "soft_reboot":
            if not self.cfg.tv_ip:
                raise ValueError("TV IP address is not configured.")
            return soft_reboot_tv(self.cfg.tv_ip, port=self.cfg.tv_ws_port, token_file=self.cfg.tv_token_file, hold_seconds=3.5)
        raise ValueError(f"Unsupported power action '{action}'. Use 'wake', 'power_off', or 'soft_reboot'.")

    def _tool_diagnose_earc(self, args: Dict[str, Any]) -> Dict[str, Any]:
        dry_run = bool(args.get("dry_run", False))
        do_reset = bool(args.get("soft_reset", False))
        strategy = str(args.get("strategy") or "auto")
        ambeo_ip = self.store.get_setting("ambeo_ip").strip() or self.cfg.ambeo_ip

        dry_diag = lambda: diagnose_earc_health(
            tv_ip=self.cfg.tv_ip,
            ambeo_ip=ambeo_ip,
            tv_rest_probe=lambda ip: ProbeResult("tv_rest", True, 0.1, {"dry_run": True, "ip": ip, "is_awake": True}),
            tv_dlna_probe=lambda ip: ProbeResult("tv_dlna_audio", True, 0.1, {"dry_run": True, "port_9197": "simulated"}),
            ambeo_probe=lambda ip: ProbeResult("ambeo_soundbar", True, 0.1, {"dry_run": True, "configured": bool(ip), "is_earc_input": True}),
        )

        if do_reset:
            return perform_earc_soft_reset(
                tv_ip=self.cfg.tv_ip,
                ambeo_ip=ambeo_ip,
                strategy=strategy,
                token_file=self.cfg.tv_token_file,
                dry_run=dry_run,
                diagnose_fn=dry_diag if dry_run else None,
            )
        return dry_diag() if dry_run else diagnose_earc_health(tv_ip=self.cfg.tv_ip, ambeo_ip=ambeo_ip)

    def _tool_download_to_server(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if self.download_manager is None:
            raise RuntimeError("DownloadManager is not enabled.")
        imdb_id = str(args.get("imdb_id") or "").strip()
        query = str(args.get("query") or "").strip()
        req_type = str(args.get("media_type") or "auto").lower()
        season = int(args["season"]) if args.get("season") is not None else None
        episode = int(args["episode"]) if args.get("episode") is not None else None
        resolution = str(args.get("resolution") or "any").lower()
        max_size_gb = float(args["max_size_gb"]) if args.get("max_size_gb") is not None else None
        fit_free_space = bool(args.get("fit_free_space", False))
        if not imdb_id and not query:
            raise ValueError("Provide either 'imdb_id' or 'query'.")
        if (season is not None or episode is not None) and req_type == "auto":
            req_type = "series"

        resolved_title = None
        if not imdb_id:
            tmdb_key = self.store.get_setting("tmdb_api_key").strip()
            mtype_search = req_type if req_type in ("movie", "series") else "movie"
            hits = search_titles(query, media_type=mtype_search, limit=3, tmdb_api_key=tmdb_key)
            if not hits and req_type == "auto":
                hits = search_titles(query, media_type="series", limit=3, tmdb_api_key=tmdb_key)
            if not hits:
                raise ValueError(f"No media found for query '{query}'.")
            resolved_title = hits[0]
            imdb_id = resolved_title.imdb_id
            media_type = resolved_title.media_type
        else:
            if req_type in ("movie", "series"):
                media_type = req_type
            else:
                if get_title_metadata(imdb_id, media_type="movie", timeout=6.0):
                    media_type = "movie"
                elif get_title_metadata(imdb_id, media_type="series", timeout=6.0):
                    media_type = "series"
                else:
                    media_type = "movie"

        meta = get_title_metadata(imdb_id, media_type=media_type) or resolved_title
        title_name = meta.name if meta else (query or imdb_id)
        year = meta.year if meta else ""
        poster = meta.poster if meta else ""
        runtime_minutes = meta.runtime_minutes if meta else (45.0 if media_type == "series" else 120.0)

        if media_type == "series" and (season is None or episode is None):
            cw_items = self._get_enriched_continue_watching(include_caught_up=True)
            cw_match = next((x for x in cw_items if x.get("imdb_id") == imdb_id), None)
            if cw_match and cw_match.get("season") and cw_match.get("episode"):
                season = season or int(cw_match["season"])
                episode = episode or int(cw_match["episode"])
            else:
                season = season or 1
                episode = episode or 1

        # Check local library BEFORE hitting Torrentio!
        if self.local_media is not None:
            existing = self.local_media.find_local_media(
                imdb_id=imdb_id,
                title=title_name,
                media_type=media_type,
                season=season,
                episode=episode,
                scan_if_missing=True,
            )
            if existing is not None:
                return {
                    "already_local": True,
                    "local_media": existing,
                    "message": "Already exists locally on disk (validated Q80T-compatible).",
                }

        candidates = fetch_all_torrent_streams(
            imdb_id,
            media_type=media_type,
            season=season,
            episode=episode,
            primary_fn=fetch_torrentio_streams,
            backup_fn=fetch_torrentsdb_streams,
        )
        scored = rank_candidates(candidates, runtime_minutes=runtime_minutes, require_seeders=True, include_blocked=False)
        if resolution in ("2160p", "1080p"):
            scored = [s for s in scored if s.tags.resolution == resolution]
        if not scored:
            raise ValueError(f"No playable Samsung Q80T torrents found to download for {title_name}.")

        serialized = [
            {
                "title": s.candidate.title,
                "info_hash": s.candidate.info_hash,
                "file_idx": s.candidate.file_idx,
                "size_bytes": s.candidate.size_bytes,
                "seeders": s.candidate.seeders,
                "provider": s.candidate.provider,
                "raw_description": s.candidate.raw_description,
                "magnet": s.candidate.magnet,
                "score": s.score,
            }
            for s in scored[:40]
        ]
        return self.download_manager.start_download(
            title=title_name,
            imdb_id=imdb_id,
            candidates=serialized,
            media_type=media_type,
            year=year,
            poster=poster,
            season=season,
            episode=episode,
            runtime_minutes=runtime_minutes,
            max_size_gb=max_size_gb,
            fit_free_space=fit_free_space,
        )

    def _tool_get_downloads(self, _args: Dict[str, Any]) -> Dict[str, Any]:
        if self.download_manager is None:
            return {"jobs": [], "storage": {}}
        return {
            "jobs": self.download_manager.list_jobs(),
            "storage": self.local_media.get_storage_status() if self.local_media else {},
        }

    def _tool_cancel_download(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if self.download_manager is None:
            raise RuntimeError("DownloadManager is not enabled.")
        job_id = str(args.get("job_id") or "").strip()
        if not job_id:
            raise ValueError("Missing required parameter 'job_id'.")
        return self.download_manager.cancel_download(job_id)

    def _tool_list_local_library(self, args: Dict[str, Any]) -> Dict[str, Any]:
        if self.local_media is None:
            return {"count": 0, "items": [], "storage": {}}
        mtype = str(args.get("media_type") or "all").lower()
        items = self.local_media.list_indexed(media_type=mtype if mtype in ("movie", "series") else None)
        return {
            "count": len(items),
            "items": items,
            "storage": self.local_media.get_storage_status(),
        }

    # -- Resource Reader ----------------------------------------------------
    def _read_resource(self, uri: str) -> Dict[str, Any]:
        if uri == "smartmedia://status":
            data = self._tool_get_tv_status({})
        elif uri == "smartmedia://continue-watching":
            data = self._tool_get_continue_watching({"include_caught_up": True})
        else:
            raise KeyError(f"Unknown resource URI: {uri}")
        return {
            "contents": [
                {
                    "uri": uri,
                    "mimeType": "application/json",
                    "text": json.dumps(data, ensure_ascii=False, indent=2),
                }
            ]
        }

    # -- JSON-RPC 2.0 Router ------------------------------------------------
    def handle_jsonrpc(self, payload: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        """Process a single JSON-RPC 2.0 MCP message. Returns None for notifications."""
        if not isinstance(payload, dict) or payload.get("jsonrpc") != "2.0":
            return {
                "jsonrpc": "2.0",
                "id": payload.get("id") if isinstance(payload, dict) else None,
                "error": {"code": -32600, "message": "Invalid JSON-RPC 2.0 request."},
            }

        req_id = payload.get("id")
        method = str(payload.get("method") or "")
        params = payload.get("params") or {}

        # Notifications have no 'id'
        if req_id is None and method.startswith("notifications/"):
            return None

        try:
            if method == "initialize":
                client_ver = str(params.get("protocolVersion") or SUPPORTED_PROTOCOL_VERSIONS[0])
                proto_ver = client_ver if client_ver in SUPPORTED_PROTOCOL_VERSIONS else SUPPORTED_PROTOCOL_VERSIONS[0]
                result: Dict[str, Any] = {
                    "protocolVersion": proto_ver,
                    "capabilities": {
                        "tools": {"listChanged": False},
                        "resources": {"listChanged": False},
                    },
                    "serverInfo": SERVER_INFO,
                    "instructions": (
                        "smart-media controls the home 4K HDR Samsung QE65Q80T TV streamer. "
                        "Use `play_on_tv` to search and cast any movie or TV episode in one step, "
                        "`download_to_server` / `get_downloads` / `cancel_download` / `list_local_library` "
                        "to pre-download movies or episodes to the NUC local storage (auto-cancelling P2P if already local), "
                        "`diagnose_earc` to diagnose or soft-reset Samsung Q80T <-> Ambeo eARC audio, "
                        "`get_continue_watching` to see what the family is watching, and "
                        "`control_tv_playback` / `set_subtitles` / `get_tv_status` to manage playback."
                    ),
                }
                return {"jsonrpc": "2.0", "id": req_id, "result": result}

            if method == "ping":
                return {"jsonrpc": "2.0", "id": req_id, "result": {}}

            if method == "tools/list":
                return {"jsonrpc": "2.0", "id": req_id, "result": {"tools": MCP_TOOLS}}

            if method == "tools/call":
                name = str(params.get("name") or "")
                arguments = params.get("arguments") or {}
                dispatch = {
                    "search_media": self._tool_search_media,
                    "get_continue_watching": self._tool_get_continue_watching,
                    "get_recommendations": self._tool_get_recommendations,
                    "get_series_episodes": self._tool_get_series_episodes,
                    "play_on_tv": self._tool_play_on_tv,
                    "get_tv_status": self._tool_get_tv_status,
                    "control_tv_playback": self._tool_control_tv_playback,
                    "set_subtitles": self._tool_set_subtitles,
                    "tv_power": self._tool_tv_power,
                    "diagnose_earc": self._tool_diagnose_earc,
                    "download_to_server": self._tool_download_to_server,
                    "get_downloads": self._tool_get_downloads,
                    "cancel_download": self._tool_cancel_download,
                    "list_local_library": self._tool_list_local_library,
                }
                handler = dispatch.get(name)
                if handler is None:
                    return {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": {"code": -32601, "message": f"Unknown tool: {name}"},
                    }
                mcp_logger.info("MCP tools/call %s args=%s", name, json.dumps(arguments, ensure_ascii=False))
                try:
                    data = handler(arguments)
                    return {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [
                                {"type": "text", "text": json.dumps(data, ensure_ascii=False, indent=2)}
                            ],
                            "structuredContent": data,
                            "isError": False,
                        },
                    }
                except Exception as tool_exc:
                    mcp_logger.warning("MCP tool %s failed: %s", name, tool_exc)
                    return {
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "content": [{"type": "text", "text": f"Error: {tool_exc}"}],
                            "isError": True,
                        },
                    }

            if method == "resources/list":
                return {"jsonrpc": "2.0", "id": req_id, "result": {"resources": MCP_RESOURCES}}

            if method == "resources/read":
                uri = str(params.get("uri") or "")
                return {"jsonrpc": "2.0", "id": req_id, "result": self._read_resource(uri)}

            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32601, "message": f"Method not found: {method}"},
            }
        except KeyError as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32002, "message": str(exc)},
            }
        except Exception as exc:
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "error": {"code": -32603, "message": f"Internal MCP error: {exc}"},
            }


# ---------------------------------------------------------------------------
# FastAPI Mounting (Streamable HTTP /mcp + Legacy SSE /mcp/sse & /mcp/messages)
# ---------------------------------------------------------------------------

def mount_mcp_routes(
    app: FastAPI,
    cfg: Config,
    store: HistoryStore,
    pm: PlaybackManager,
    local_media: Optional[LocalMediaIndex] = None,
    download_manager: Optional[DownloadManager] = None,
) -> SmartMediaMCP:
    """Attach Streamable HTTP & Legacy SSE MCP endpoints onto the FastAPI app."""
    mcp = SmartMediaMCP(cfg=cfg, store=store, pm=pm, local_media=local_media, download_manager=download_manager)
    sse_sessions: Dict[str, asyncio.Queue] = {}

    @app.post("/mcp")
    async def mcp_streamable_post(request: Request) -> Response:
        try:
            body = await request.json()
        except Exception:
            return JSONResponse(
                status_code=400,
                content={
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": "Parse error: invalid JSON."},
                },
            )

        session_id = request.headers.get("mcp-session-id") or uuid.uuid4().hex
        headers = {"Mcp-Session-Id": session_id}

        # Support JSON-RPC batch arrays or single objects
        if isinstance(body, list):
            responses = []
            for item in body:
                resp = await anyio.to_thread.run_sync(mcp.handle_jsonrpc, item)
                if resp is not None:
                    responses.append(resp)
            if not responses:
                return Response(status_code=202, headers=headers)
            return JSONResponse(content=responses, headers=headers)

        resp = await anyio.to_thread.run_sync(mcp.handle_jsonrpc, body)
        if resp is None:
            return Response(status_code=202, headers=headers)
        return JSONResponse(content=resp, headers=headers)

    @app.get("/mcp")
    async def mcp_streamable_get() -> JSONResponse:
        return JSONResponse(
            content={
                "server": SERVER_INFO,
                "transport": "streamable-http",
                "endpoint": "/mcp",
                "legacy_sse_endpoint": "/mcp/sse",
                "tools": [t["name"] for t in MCP_TOOLS],
            }
        )

    @app.delete("/mcp")
    async def mcp_streamable_delete(request: Request) -> Response:
        sid = request.headers.get("mcp-session-id")
        if sid:
            sse_sessions.pop(sid, None)
        return Response(status_code=200)

    @app.get("/mcp/sse")
    async def mcp_legacy_sse() -> StreamingResponse:
        sid = uuid.uuid4().hex
        q: asyncio.Queue = asyncio.Queue(maxsize=64)
        sse_sessions[sid] = q

        async def _stream():
            try:
                yield f"event: endpoint\ndata: /mcp/messages?session_id={sid}\n\n"
                while True:
                    try:
                        msg = await asyncio.wait_for(q.get(), timeout=20.0)
                        yield f"event: message\ndata: {json.dumps(msg, ensure_ascii=False)}\n\n"
                    except asyncio.TimeoutError:
                        yield ": keepalive\n\n"
            finally:
                sse_sessions.pop(sid, None)

        return StreamingResponse(
            _stream(),
            media_type="text/event-stream",
            headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
        )

    @app.post("/mcp/messages")
    async def mcp_legacy_messages(request: Request, session_id: str = "") -> Response:
        try:
            body = await request.json()
        except Exception:
            return JSONResponse(
                status_code=400,
                content={
                    "jsonrpc": "2.0",
                    "id": None,
                    "error": {"code": -32700, "message": "Invalid JSON."},
                },
            )
        resp = await anyio.to_thread.run_sync(mcp.handle_jsonrpc, body)
        q = sse_sessions.get(session_id)
        if q is not None:
            if resp is not None:
                await q.put(resp)
            return Response(status_code=202)
        if resp is None:
            return Response(status_code=202)
        return JSONResponse(content=resp)

    return mcp


# ---------------------------------------------------------------------------
# Stdio MCP CLI Proxy (for stdio-only MCP hosts)
# ---------------------------------------------------------------------------

def run_stdio_proxy(endpoint_url: Optional[str] = None) -> None:
    """Run a stdio MCP server forwarding JSON-RPC requests to the live NUC /mcp endpoint."""
    url = (endpoint_url or os.getenv("SMART_MEDIA_MCP_URL") or "http://10.0.1.238:8088/mcp").strip()
    session_id = uuid.uuid4().hex

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = urllib.request.Request(
                url,
                data=line.encode("utf-8"),
                method="POST",
                headers={
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "Mcp-Session-Id": session_id,
                },
            )
            with urllib.request.urlopen(req, timeout=45.0) as resp:
                if resp.status == 202:
                    continue
                body = resp.read().decode("utf-8").strip()
                if body:
                    sys.stdout.write(body + "\n")
                    sys.stdout.flush()
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace").strip()
            if err_body:
                sys.stdout.write(err_body + "\n")
                sys.stdout.flush()
        except Exception as exc:
            try:
                parsed = json.loads(line)
                rid = parsed.get("id")
            except Exception:
                rid = None
            if rid is not None:
                err = {
                    "jsonrpc": "2.0",
                    "id": rid,
                    "error": {"code": -32000, "message": f"smart-media MCP proxy error ({url}): {exc}"},
                }
                sys.stdout.write(json.dumps(err) + "\n")
                sys.stdout.flush()


if __name__ == "__main__":
    run_stdio_proxy(sys.argv[1] if len(sys.argv) > 1 else None)
