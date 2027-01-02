"""Movie/Series search (Cinemeta) and torrent discovery (Torrentio + TorrentsDB + optional Prowlarr)."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import difflib
import json
import os
import re
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from quality_scorer import TorrentCandidate


CINEMETA_BASE = "https://v3-cinemeta.strem.io"
TORRENTIO_BASE = "https://torrentio.strem.fun"
TORRENTSDB_BASE = "https://torrentsdb.com"
IMDB_SUGGEST_BASE = "https://v3.sg.media-imdb.com/suggestion/x"
TMDB_BASE = "https://api.themoviedb.org/3"
TMDB_IMG_BASE = "https://image.tmdb.org/t/p/w342"

_META_CACHE_TTL_SEC = 6 * 3600.0
_meta_cache: Dict[str, Tuple[float, Optional[dict]]] = {}

DEFAULT_USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) smart-media/1.0"

# Fast, verified public trackers appended to magnets to speed up peer discovery in TorrServer
DEFAULT_TRACKERS = (
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://exodus.desync.com:6969/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://tracker.dler.org:6969/announce",
    "udp://explodie.org:6969/announce",
    "udp://tracker.tiny-vps.com:6969/announce",
    "http://tracker.opentrackr.org:1337/announce",
)

_RE_SEEDERS = re.compile(r"👤\s*(\d+)")
_RE_SIZE = re.compile(r"💾\s*([\d.]+)\s*(TB|GB|MB|KB)", re.IGNORECASE)
_RE_PROVIDER = re.compile(r"⚙️\s*([^\n]+)")
_RE_RUNTIME = re.compile(r"(\d+)\s*min", re.IGNORECASE)


@dataclass
class MediaTitle:
    imdb_id: str
    name: str
    year: str = ""
    media_type: str = "movie"
    runtime_minutes: float = 120.0
    poster: str = ""


def _http_get_json(url: str, headers: Optional[dict] = None, timeout: float = 12.0) -> dict:
    req_headers = {"User-Agent": DEFAULT_USER_AGENT, "Accept": "application/json"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, headers=req_headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def parse_size_to_bytes(size_value: float, unit: str) -> int:
    multipliers = {
        "KB": 1024,
        "MB": 1024 ** 2,
        "GB": 1024 ** 3,
        "TB": 1024 ** 4,
    }
    return int(size_value * multipliers.get(unit.upper(), 1))


def build_magnet_uri(
    info_hash: str,
    display_name: str = "",
    trackers: tuple[str, ...] = DEFAULT_TRACKERS,
) -> str:
    ih = info_hash.strip().lower()
    parts = [f"magnet:?xt=urn:btih:{ih}"]
    if display_name:
        parts.append(f"dn={urllib.parse.quote(display_name)}")
    for tr in trackers:
        parts.append(f"tr={urllib.parse.quote(tr, safe='')}")
    return "&".join(parts)


def parse_runtime_minutes(runtime_str: str, default: float = 120.0) -> float:
    if not runtime_str:
        return default
    m = _RE_RUNTIME.search(str(runtime_str))
    if m:
        val = float(m.group(1))
        if val > 0:
            return val
    try:
        val = float(runtime_str)
        if val > 0:
            return val
    except ValueError:
        pass
    return default


def search_imdb_suggestions(
    query: str,
    media_type: str = "movie",
    limit: int = 12,
    timeout: float = 6.0,
) -> List[Tuple[MediaTitle, int]]:
    """Query IMDb's official typo-tolerant suggestion API (free, no API key).

    Returns list of (MediaTitle, imdb_popularity_rank) pairs.
    """
    q = query.strip()
    if not q:
        return []
    encoded = urllib.parse.quote(q)
    url = f"{IMDB_SUGGEST_BASE}/{encoded}.json"
    try:
        data = _http_get_json(url, timeout=timeout)
    except Exception:
        return []

    wanted_qids = (
        {"tvSeries", "tvMiniSeries"}
        if media_type == "series"
        else {"movie", "tvMovie"}
    )
    all_valid_qids = {"movie", "tvMovie", "tvSeries", "tvMiniSeries"}

    matched: List[Tuple[MediaTitle, int]] = []
    cross_type: List[Tuple[MediaTitle, int]] = []
    for item in data.get("d") or []:
        imdb_id = str(item.get("id") or "").strip()
        if not imdb_id.startswith("tt"):
            continue
        qid = str(item.get("qid") or "")
        if qid and qid not in all_valid_qids:
            continue
        mtype = "series" if qid in ("tvSeries", "tvMiniSeries") else "movie"
        poster = ""
        img = item.get("i")
        if isinstance(img, dict):
            raw_img = str(img.get("imageUrl") or "")
            # Request lightweight thumbnail from IMDb CDN instead of 5MB full-res poster
            if raw_img.endswith(".jpg") and "_V1_" in raw_img:
                poster = raw_img.replace("._V1_.", "._V1_UX342_.")
            else:
                poster = raw_img
        rank = int(item.get("rank") or 999999)
        title_obj = MediaTitle(
            imdb_id=imdb_id,
            name=str(item.get("l") or ""),
            year=str(item.get("y") or ""),
            media_type=mtype,
            runtime_minutes=45.0 if mtype == "series" else 120.0,
            poster=poster,
        )
        if qid in wanted_qids or not qid:
            matched.append((title_obj, rank))
        else:
            cross_type.append((title_obj, rank))

    # Prefer matching media type, but keep popular cross-type hits as fallback
    combined = matched if matched else cross_type
    combined.sort(key=lambda pair: pair[1])
    return combined[:limit]


def search_tmdb_titles(
    query: str,
    api_key: str,
    media_type: str = "movie",
    limit: int = 8,
    timeout: float = 6.0,
) -> List[MediaTitle]:
    """Optional TMDB search (supports Hebrew queries and strong typo tolerance)."""
    key = api_key.strip()
    if not key or not query.strip():
        return []

    endpoint = "tv" if media_type == "series" else "movie"
    params = {"query": query.strip(), "language": "he-IL", "include_adult": "false"}
    headers: Dict[str, str] = {}
    if key.startswith("eyJ") and len(key) > 60:
        headers["Authorization"] = f"Bearer {key}"
    else:
        params["api_key"] = key

    try:
        url = f"{TMDB_BASE}/search/{endpoint}?{urllib.parse.urlencode(params)}"
        data = _http_get_json(url, headers=headers, timeout=timeout)
    except Exception:
        return []

    results: List[MediaTitle] = []
    for item in (data.get("results") or [])[:limit]:
        tid = item.get("id")
        if not tid:
            continue
        # Resolve IMDb ID via external_ids
        ext_params = {} if headers else {"api_key": key}
        ext_url = f"{TMDB_BASE}/{endpoint}/{tid}/external_ids"
        if ext_params:
            ext_url += f"?{urllib.parse.urlencode(ext_params)}"
        try:
            ext = _http_get_json(ext_url, headers=headers, timeout=4.0)
            imdb_id = str(ext.get("imdb_id") or "").strip()
        except Exception:
            imdb_id = ""
        if not imdb_id.startswith("tt"):
            continue
        name = str(item.get("title") or item.get("name") or item.get("original_title") or item.get("original_name") or "")
        rel = str(item.get("release_date") or item.get("first_air_date") or "")
        poster_path = item.get("poster_path")
        results.append(
            MediaTitle(
                imdb_id=imdb_id,
                name=name,
                year=rel[:4] if len(rel) >= 4 else "",
                media_type=media_type,
                runtime_minutes=45.0 if media_type == "series" else 120.0,
                poster=f"{TMDB_IMG_BASE}{poster_path}" if poster_path else "",
            )
        )
    return results


def _search_relevance_score(
    query: str,
    title: MediaTitle,
    imdb_rank: Optional[int],
    in_cinemeta: bool,
    cinemeta_pos: int,
    wanted_type: str,
) -> float:
    q_low = query.strip().lower()
    name_low = title.name.strip().lower()
    sim = difflib.SequenceMatcher(None, q_low, name_low).ratio()
    score = sim * 50.0
    if q_low == name_low:
        score += 35.0
    elif name_low.startswith(q_low):
        score += 18.0
    elif q_low in name_low:
        score += 10.0

    # Strong popularity boost so famous titles beat obscure exact-typo clones
    # (e.g., 'interstelar' -> Interstellar rank 172 beats Interstelar rank 82,906!)
    if imdb_rank is not None:
        if imdb_rank <= 500:
            score += 45.0
        elif imdb_rank <= 2500:
            score += 32.0
        elif imdb_rank <= 10000:
            score += 20.0
        elif imdb_rank <= 50000:
            score += 8.0

    if in_cinemeta:
        score += max(4.0, 22.0 - cinemeta_pos * 2.0)

    if title.media_type == wanted_type:
        score += 12.0
    if title.poster:
        score += 4.0

    return score


def search_titles(
    query: str,
    media_type: str = "movie",
    limit: int = 10,
    timeout: float = 10.0,
    tmdb_api_key: str = "",
) -> List[MediaTitle]:
    """Typo-tolerant multi-source search combining IMDb Suggestions, Cinemeta, and optional TMDB."""
    q = query.strip()
    if not q:
        return []
    if re.fullmatch(r"tt\d{5,10}", q):
        meta = get_title_metadata(q, media_type=media_type, timeout=timeout)
        return [meta] if meta else [MediaTitle(imdb_id=q, name=q, media_type=media_type)]

    has_non_ascii = any(ord(ch) > 127 for ch in q)
    merged: Dict[str, MediaTitle] = {}
    imdb_ranks: Dict[str, int] = {}
    cinemeta_pos: Dict[str, int] = {}

    # 1. Cinemeta search (fast catalog search)
    try:
        encoded = urllib.parse.quote(q)
        url = f"{CINEMETA_BASE}/catalog/{media_type}/top/search={encoded}.json"
        data = _http_get_json(url, timeout=min(timeout, 6.0))
        metas = data.get("metas") or []
        for idx, item in enumerate(metas[:limit]):
            imdb_id = str(item.get("imdb_id") or item.get("id") or "")
            if not imdb_id.startswith("tt"):
                continue
            default_rt = 45.0 if media_type == "series" else 120.0
            merged[imdb_id] = MediaTitle(
                imdb_id=imdb_id,
                name=str(item.get("name") or ""),
                year=str(item.get("releaseInfo") or item.get("year") or ""),
                media_type=media_type,
                runtime_minutes=parse_runtime_minutes(str(item.get("runtime") or ""), default=default_rt),
                poster=str(item.get("poster") or ""),
            )
            cinemeta_pos[imdb_id] = idx
    except Exception:
        pass

    # 2. IMDb Suggestion API (free, typo-tolerant: "pich perfct", "incepshion", "breking bad")
    for title_obj, rank in search_imdb_suggestions(q, media_type=media_type, limit=limit, timeout=min(timeout, 6.0)):
        imdb_ranks[title_obj.imdb_id] = rank
        if title_obj.imdb_id not in merged:
            merged[title_obj.imdb_id] = title_obj
        elif not merged[title_obj.imdb_id].poster and title_obj.poster:
            merged[title_obj.imdb_id].poster = title_obj.poster

    # 3. Optional TMDB search (great for Hebrew queries like "בין כוכבים" / "התחלה" & heavy typos)
    eff_tmdb = tmdb_api_key.strip() or os.getenv("TMDB_API_KEY", "").strip()
    if eff_tmdb and (has_non_ascii or len(merged) < 3):
        for t_obj in search_tmdb_titles(q, api_key=eff_tmdb, media_type=media_type, limit=6, timeout=min(timeout, 6.0)):
            if t_obj.imdb_id not in merged:
                merged[t_obj.imdb_id] = t_obj
                imdb_ranks.setdefault(t_obj.imdb_id, 1500)

    # 4. Relaxed token fallback if query had multiple words with a severe typo and returned nothing
    if not merged and " " in q:
        longest_word = max(q.split(), key=len)
        if len(longest_word) >= 4:
            for title_obj, rank in search_imdb_suggestions(longest_word, media_type=media_type, limit=limit, timeout=5.0):
                imdb_ranks[title_obj.imdb_id] = rank
                merged.setdefault(title_obj.imdb_id, title_obj)

    ranked = sorted(
        merged.values(),
        key=lambda t: _search_relevance_score(
            query=q,
            title=t,
            imdb_rank=imdb_ranks.get(t.imdb_id),
            in_cinemeta=t.imdb_id in cinemeta_pos,
            cinemeta_pos=cinemeta_pos.get(t.imdb_id, 99),
            wanted_type=media_type,
        ),
        reverse=True,
    )
    return ranked[:limit]


def fetch_cinemeta_raw_meta(
    imdb_id: str,
    media_type: str = "movie",
    timeout: float = 6.0,
) -> Optional[dict]:
    """Fetch and cache full Cinemeta `meta` dict (including `released` and series `videos`)."""
    ck = f"{media_type}:{imdb_id}"
    cached = _meta_cache.get(ck)
    if cached and (time.time() - cached[0]) < _META_CACHE_TTL_SEC:
        return cached[1]

    url = f"{CINEMETA_BASE}/meta/{media_type}/{imdb_id}.json"
    try:
        data = _http_get_json(url, timeout=timeout)
        meta = data.get("meta")
        result = meta if isinstance(meta, dict) else None
    except Exception:
        result = None
    _meta_cache[ck] = (time.time(), result)
    return result


def parse_iso_date(iso_str: str) -> Optional[datetime]:
    if not iso_str:
        return None
    try:
        cleaned = str(iso_str).strip().replace("Z", "+00:00")
        dt = datetime.fromisoformat(cleaned)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except Exception:
        return None


def format_release_date(iso_str: str) -> str:
    """Format ISO date string as DD/MM/YYYY for compact UI display."""
    dt = parse_iso_date(iso_str)
    if not dt:
        return ""
    return dt.strftime("%d/%m/%Y")


def resolve_series_episode_status(
    meta: Optional[dict],
    current_season: Optional[int],
    current_episode: Optional[int],
    is_completed: bool,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Resolve exact episode release date and whether a newer aired episode exists.

    Handles season rollovers (e.g. S01E10 -> S02E01) and distinguishes between:
    - available=True: in-progress episode OR next aired episode ready to watch
    - available=False, upcoming=True: next episode exists with future release date
    - available=False, caught_up=True: no newer episodes exist in Cinemeta
    """
    now_dt = now or datetime.now(timezone.utc)
    if not isinstance(meta, dict):
        return {
            "available": True,
            "caught_up": False,
            "upcoming": False,
            "season": current_season,
            "episode": (int(current_episode) + 1) if (is_completed and current_episode) else current_episode,
            "release_date": "",
            "episode_title": "",
        }

    # Build sorted list of real episodes (season >= 1, episode >= 1)
    episodes: List[Tuple[int, int, dict]] = []
    for v in meta.get("videos") or []:
        try:
            s = int(v.get("season") or 0)
            e = int(v.get("episode") or 0)
        except (TypeError, ValueError):
            continue
        if s >= 1 and e >= 1:
            episodes.append((s, e, v))
    episodes.sort(key=lambda x: (x[0], x[1]))

    if not episodes:
        return {
            "available": not is_completed,
            "caught_up": is_completed,
            "upcoming": False,
            "season": current_season,
            "episode": current_episode,
            "release_date": format_release_date(str(meta.get("released") or "")),
            "episode_title": "",
        }

    cur_s = int(current_season or 0)
    cur_e = int(current_episode or 0)

    if not is_completed and cur_s >= 1 and cur_e >= 1:
        # In-progress episode: return its exact release date
        cur_vid = next((v for s, e, v in episodes if s == cur_s and e == cur_e), None)
        rel_str = format_release_date(str((cur_vid or {}).get("released") or meta.get("released") or ""))
        return {
            "available": True,
            "caught_up": False,
            "upcoming": False,
            "season": cur_s,
            "episode": cur_e,
            "release_date": rel_str,
            "episode_title": str((cur_vid or {}).get("title") or (cur_vid or {}).get("name") or ""),
        }

    # Completed episode (or series marked watched without specific S/E):
    # Find the next episode after (cur_s, cur_e)
    if cur_s >= 1 and cur_e >= 1:
        next_candidates = [(s, e, v) for s, e, v in episodes if (s, e) > (cur_s, cur_e)]
    else:
        # Series was marked watched without episode info -> treat as caught up on latest aired
        next_candidates = []

    if not next_candidates:
        # Caught up — no newer episodes exist!
        last_vid = next((v for s, e, v in episodes if s == cur_s and e == cur_e), episodes[-1][2])
        return {
            "available": False,
            "caught_up": True,
            "upcoming": False,
            "season": cur_s or episodes[-1][0],
            "episode": cur_e or episodes[-1][1],
            "release_date": format_release_date(str(last_vid.get("released") or meta.get("released") or "")),
            "episode_title": str(last_vid.get("title") or last_vid.get("name") or ""),
        }

    ns, ne, nv = next_candidates[0]
    rel_iso = str(nv.get("released") or "")
    rel_dt = parse_iso_date(rel_iso)
    rel_str = format_release_date(rel_iso)
    ep_title = str(nv.get("title") or nv.get("name") or "")

    if rel_dt and rel_dt > now_dt:
        return {
            "available": False,
            "caught_up": False,
            "upcoming": True,
            "season": ns,
            "episode": ne,
            "release_date": rel_str,
            "episode_title": ep_title,
        }

    return {
        "available": True,
        "caught_up": False,
        "upcoming": False,
        "season": ns,
        "episode": ne,
        "release_date": rel_str,
        "episode_title": ep_title,
    }


def build_series_episode_catalog(
    meta: Optional[dict],
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Build structured season -> episodes catalog from Cinemeta series metadata."""
    if not isinstance(meta, dict):
        return {"seasons": [], "episodes_by_season": {}}

    now_dt = now or datetime.now(timezone.utc)
    by_season: Dict[int, List[Dict[str, Any]]] = {}
    seen: set = set()
    for v in meta.get("videos") or []:
        if not isinstance(v, dict):
            continue
        try:
            s = int(v.get("season") or 0)
            e = int(v.get("episode") or v.get("number") or 0)
        except (TypeError, ValueError):
            continue
        if s <= 0 or e <= 0 or (s, e) in seen:
            continue
        seen.add((s, e))
        rel_iso = str(v.get("released") or "")
        rel_dt = parse_iso_date(rel_iso)
        aired = True if (rel_dt is None or rel_dt <= now_dt) else False
        by_season.setdefault(s, []).append(
            {
                "episode": e,
                "title": str(v.get("title") or v.get("name") or "").strip(),
                "release_date": format_release_date(rel_iso),
                "aired": aired,
            }
        )

    seasons_sorted = sorted(by_season.keys())
    episodes_by_season: Dict[str, List[Dict[str, Any]]] = {}
    for s in seasons_sorted:
        eps = sorted(by_season[s], key=lambda item: item["episode"])
        episodes_by_season[str(s)] = eps

    return {
        "seasons": seasons_sorted,
        "episodes_by_season": episodes_by_season,
    }


def get_title_metadata(
    imdb_id: str,
    media_type: str = "movie",
    timeout: float = 10.0,
) -> Optional[MediaTitle]:
    """Fetch full Cinemeta metadata (including accurate runtime) for an IMDb ID."""
    meta = fetch_cinemeta_raw_meta(imdb_id, media_type=media_type, timeout=timeout)
    if not isinstance(meta, dict):
        return None
    default_rt = 45.0 if media_type == "series" else 120.0
    return MediaTitle(
        imdb_id=imdb_id,
        name=str(meta.get("name") or imdb_id),
        year=str(meta.get("releaseInfo") or meta.get("year") or ""),
        media_type=media_type,
        runtime_minutes=parse_runtime_minutes(str(meta.get("runtime") or ""), default=default_rt),
        poster=str(meta.get("poster") or ""),
    )


def parse_torrentio_stream(stream: dict, default_provider: str = "Torrentio") -> Optional[TorrentCandidate]:
    """Parse a single Stremio-protocol torrent stream (Torrentio / TorrentsDB) into a TorrentCandidate."""
    info_hash = str(stream.get("infoHash") or "").strip().lower()
    if len(info_hash) != 40:
        return None

    name_field = str(stream.get("name") or "")
    title_field = str(stream.get("title") or "")
    hints = stream.get("behaviorHints") or {}
    filename = str(hints.get("filename") or "").strip()

    first_line = title_field.splitlines()[0].strip() if title_field else ""
    display_title = filename or first_line or info_hash

    seeders = 0
    m_seed = _RE_SEEDERS.search(title_field)
    if m_seed:
        seeders = int(m_seed.group(1))

    size_bytes = 0
    m_size = _RE_SIZE.search(title_field)
    if m_size:
        size_bytes = parse_size_to_bytes(float(m_size.group(1)), m_size.group(2))

    provider = ""
    m_prov = _RE_PROVIDER.search(title_field)
    if m_prov:
        provider = m_prov.group(1).strip()

    file_idx = stream.get("fileIdx")
    if file_idx is not None:
        try:
            file_idx = int(file_idx)
        except (TypeError, ValueError):
            file_idx = None

    # Combine name (e.g. "Torrentio\n4k DV | HDR10+") and title for complete tag parsing
    raw_desc = f"{name_field} | {title_field}"
    magnet = build_magnet_uri(info_hash, display_name=display_title)

    return TorrentCandidate(
        title=display_title,
        info_hash=info_hash,
        file_idx=file_idx,
        size_bytes=size_bytes,
        seeders=seeders,
        provider=provider or default_provider,
        raw_description=raw_desc,
        magnet=magnet,
        trackers=list(DEFAULT_TRACKERS),
    )


def fetch_torrentio_streams(
    imdb_id: str,
    media_type: str = "movie",
    season: Optional[int] = None,
    episode: Optional[int] = None,
    base_url: str = TORRENTIO_BASE,
    timeout: float = 15.0,
    default_provider: str = "Torrentio",
) -> List[TorrentCandidate]:
    """Query a Stremio torrent indexer (Torrentio / TorrentsDB) for streams matching an IMDb ID."""
    if media_type == "series" and season is not None and episode is not None:
        stream_id = f"{imdb_id}:{season}:{episode}"
    else:
        stream_id = imdb_id

    url = f"{base_url.rstrip('/')}/stream/{media_type}/{stream_id}.json"
    data = _http_get_json(url, timeout=timeout)
    streams = data.get("streams") or []

    candidates: List[TorrentCandidate] = []
    seen_hashes = set()
    for item in streams:
        parsed = parse_torrentio_stream(item, default_provider=default_provider)
        if parsed and (parsed.info_hash, parsed.file_idx) not in seen_hashes:
            seen_hashes.add((parsed.info_hash, parsed.file_idx))
            candidates.append(parsed)
    return candidates


def fetch_torrentsdb_streams(
    imdb_id: str,
    media_type: str = "movie",
    season: Optional[int] = None,
    episode: Optional[int] = None,
    base_url: str = TORRENTSDB_BASE,
    timeout: float = 12.0,
) -> List[TorrentCandidate]:
    """Query TorrentsDB (verified public Stremio indexer) as a resilient backup/companion to Torrentio."""
    return fetch_torrentio_streams(
        imdb_id=imdb_id,
        media_type=media_type,
        season=season,
        episode=episode,
        base_url=base_url,
        timeout=timeout,
        default_provider="TorrentsDB",
    )


def fetch_all_torrent_streams(
    imdb_id: str,
    media_type: str = "movie",
    season: Optional[int] = None,
    episode: Optional[int] = None,
    timeout: float = 12.0,
    include_torrentsdb: bool = True,
    primary_fn: Any = None,
    backup_fn: Any = None,
) -> List[TorrentCandidate]:
    """Query Torrentio + TorrentsDB in parallel, deduplicate by (info_hash, file_idx), keep best seeder metadata."""
    errors: List[str] = []
    run_primary = primary_fn or fetch_torrentio_streams
    run_backup = backup_fn or fetch_torrentsdb_streams

    def _run_primary() -> List[TorrentCandidate]:
        try:
            return run_primary(
                imdb_id,
                media_type=media_type,
                season=season,
                episode=episode,
            )
        except Exception as exc:
            errors.append(f"Torrentio: {exc}")
            return []

    def _run_backup() -> List[TorrentCandidate]:
        if not include_torrentsdb:
            return []
        try:
            return run_backup(
                imdb_id,
                media_type=media_type,
                season=season,
                episode=episode,
                timeout=min(timeout, 10.0),
            )
        except Exception as exc:
            errors.append(f"TorrentsDB: {exc}")
            return []

    with ThreadPoolExecutor(max_workers=2) as pool:
        f_pri = pool.submit(_run_primary)
        f_bak = pool.submit(_run_backup)
        raw_lists = [f_pri.result(), f_bak.result()]

    merged: Dict[Tuple[str, Optional[int]], TorrentCandidate] = {}
    for cand_list in raw_lists:
        for cand in cand_list:
            key = (cand.info_hash, cand.file_idx)
            prev = merged.get(key)
            if prev is None:
                merged[key] = cand
            else:
                # Keep the record with higher seeders and richer metadata
                if cand.seeders > prev.seeders:
                    prev.seeders = cand.seeders
                if cand.size_bytes > 0 and prev.size_bytes == 0:
                    prev.size_bytes = cand.size_bytes

    if not merged and len(errors) >= (2 if include_torrentsdb else 1):
        raise RuntimeError("; ".join(errors))

    return list(merged.values())


def fetch_prowlarr_streams(
    query: str,
    base_url: str,
    api_key: str,
    timeout: float = 15.0,
) -> List[TorrentCandidate]:
    """Optional Prowlarr API integration for self-hosted indexers."""
    encoded = urllib.parse.quote(query.strip())
    url = f"{base_url.rstrip('/')}/api/v1/search?query={encoded}&type=search"
    data = _http_get_json(url, headers={"X-Api-Key": api_key}, timeout=timeout)
    if not isinstance(data, list):
        return []

    candidates: List[TorrentCandidate] = []
    seen_hashes = set()
    for item in data:
        ih = str(item.get("infoHash") or "").strip().lower()
        magnet = str(item.get("magnetUrl") or "")
        if not ih and "btih:" in magnet.lower():
            m = re.search(r"btih:([a-fA-F0-9]{40})", magnet)
            if m:
                ih = m.group(1).lower()
        if len(ih) != 40 or ih in seen_hashes:
            continue
        seen_hashes.add(ih)
        title = str(item.get("title") or ih)
        candidates.append(
            TorrentCandidate(
                title=title,
                info_hash=ih,
                file_idx=None,
                size_bytes=int(item.get("size") or 0),
                seeders=int(item.get("seeders") or 0),
                provider=str(item.get("indexer") or "Prowlarr"),
                raw_description=title,
                magnet=magnet or build_magnet_uri(ih, display_name=title),
                trackers=list(DEFAULT_TRACKERS),
            )
        )
    return candidates
