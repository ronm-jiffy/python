"""Personalized Recommendations (TMDB API) + Popular/Trending (Cinemeta fallback).

- When a free TMDB API key (v3 key OR v4 Read Access Token) is configured,
  uses TMDB `/find` + `/recommendations` seeded by the user's watch history
  (local + Stremio import), filters out already-seen titles, and maps back
  to IMDb IDs for instant playback.
- Without a TMDB key (or if history is empty), cleanly falls back to Cinemeta's
  Top/Trending catalogs filtered by unseen titles and user genre affinity.
"""

from __future__ import annotations

import json
import os
import time
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional, Set, Tuple

from history_store import HistoryStore


TMDB_BASE = "https://api.themoviedb.org/3"
TMDB_IMG_BASE = "https://image.tmdb.org/t/p/w342"
CINEMETA_BASE = "https://v3-cinemeta.strem.io"
USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) smart-media/1.0"

# Simple in-memory caches to keep Home screen snappy on the NUC
_CACHE_TTL_SEC = 1800.0
_cache: Dict[str, Tuple[float, Any]] = {}


def _cache_get(key: str) -> Any:
    entry = _cache.get(key)
    if entry and (time.time() - entry[0]) < _CACHE_TTL_SEC:
        return entry[1]
    return None


def _cache_set(key: str, value: Any) -> Any:
    _cache[key] = (time.time(), value)
    return value


def clear_recommendation_cache() -> None:
    _cache.clear()


def _tmdb_request(path: str, api_key: str, params: Optional[Dict[str, str]] = None, timeout: float = 8.0) -> dict:
    """Call TMDB v3 REST API supporting both v3 api_key and v4 Bearer token."""
    key = api_key.strip()
    query_params = dict(params or {})
    headers = {"Accept": "application/json", "User-Agent": USER_AGENT}

    # v4 Read Access Tokens are JWTs (start with "eyJ" and > 60 chars)
    if key.startswith("eyJ") and len(key) > 60:
        headers["Authorization"] = f"Bearer {key}"
    else:
        query_params["api_key"] = key

    qs = urllib.parse.urlencode(query_params)
    url = f"{TMDB_BASE}/{path.lstrip('/')}" + (f"?{qs}" if qs else "")
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def validate_tmdb_key(api_key: str) -> bool:
    """Verify a TMDB API key / Read Access Token against `/3/configuration`."""
    try:
        data = _tmdb_request("configuration", api_key, timeout=6.0)
        return isinstance(data, dict) and "images" in data
    except Exception:
        return False


def _tmdb_find_by_imdb(imdb_id: str, media_type: str, api_key: str) -> Optional[int]:
    ck = f"tmdb_find:{media_type}:{imdb_id}"
    cached = _cache_get(ck)
    if cached is not None:
        return cached

    try:
        data = _tmdb_request(f"find/{imdb_id}", api_key, params={"external_source": "imdb_id"})
        bucket = "tv_results" if media_type == "series" else "movie_results"
        items = data.get(bucket) or []
        if not items:
            # Fallback to the other bucket if type differed
            alt = "movie_results" if media_type == "series" else "tv_results"
            items = data.get(alt) or []
        if items:
            tid = int(items[0]["id"])
            return _cache_set(ck, tid)
    except Exception:
        pass
    return None


def _tmdb_get_imdb_id(tmdb_id: int, media_type: str, api_key: str) -> Optional[str]:
    ck = f"tmdb_ext:{media_type}:{tmdb_id}"
    cached = _cache_get(ck)
    if cached is not None:
        return cached

    endpoint = "tv" if media_type == "series" else "movie"
    try:
        data = _tmdb_request(f"{endpoint}/{tmdb_id}/external_ids", api_key)
        imdb_id = str(data.get("imdb_id") or "").strip()
        if imdb_id.startswith("tt"):
            return _cache_set(ck, imdb_id)
    except Exception:
        pass
    return None


def fetch_cinemeta_trending(
    media_type: str = "movie",
    exclude_imdb_ids: Optional[Set[str]] = None,
    limit: int = 12,
    timeout: float = 8.0,
) -> List[Dict[str, Any]]:
    """Fetch popular movies or series from Cinemeta (zero API key required)."""
    ck = f"cinemeta_top:{media_type}"
    raw_metas = _cache_get(ck)
    if raw_metas is None:
        url = f"{CINEMETA_BASE}/catalog/{media_type}/top.json"
        req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
            raw_metas = data.get("metas") or []
            _cache_set(ck, raw_metas)
        except Exception:
            raw_metas = []

    excluded = exclude_imdb_ids or set()
    results: List[Dict[str, Any]] = []
    for item in raw_metas:
        imdb_id = str(item.get("imdb_id") or item.get("id") or "").strip()
        if not imdb_id.startswith("tt") or imdb_id in excluded:
            continue
        results.append(
            {
                "imdb_id": imdb_id,
                "name": str(item.get("name") or ""),
                "year": str(item.get("releaseInfo") or item.get("year") or ""),
                "media_type": media_type,
                "poster": str(item.get("poster") or ""),
                "rating": str(item.get("imdbRating") or ""),
                "genres": item.get("genres") or [],
                "reason": "פופולרי עכשיו",
            }
        )
        if len(results) >= limit:
            break
    return results


def get_tmdb_recommendations(
    store: HistoryStore,
    api_key: str,
    limit: int = 12,
    max_seeds: int = 5,
) -> List[Dict[str, Any]]:
    """Build personalized recommendations from TMDB based on user's watch history."""
    seeds = store.get_watched_titles(limit=max_seeds)
    if not seeds:
        return []

    seen_ids = store.get_all_seen_imdb_ids()
    # Aggregate recommendations by (media_type, tmdb_id)
    pool: Dict[Tuple[str, int], Dict[str, Any]] = {}

    for seed in seeds:
        mtype = seed["media_type"]
        tmdb_id = _tmdb_find_by_imdb(seed["imdb_id"], mtype, api_key)
        if not tmdb_id:
            continue

        endpoint = "tv" if mtype == "series" else "movie"
        ck = f"tmdb_rec:{endpoint}:{tmdb_id}"
        rec_items = _cache_get(ck)
        if rec_items is None:
            try:
                # Request Hebrew titles with English fallback via TMDB
                data = _tmdb_request(
                    f"{endpoint}/{tmdb_id}/recommendations",
                    api_key,
                    params={"language": "he-IL", "page": "1"},
                )
                rec_items = (data.get("results") or [])[:12]
                _cache_set(ck, rec_items)
            except Exception:
                rec_items = []

        for rank_idx, rec in enumerate(rec_items):
            rec_tid = rec.get("id")
            if not rec_tid:
                continue
            key = (mtype, int(rec_tid))
            vote = float(rec.get("vote_average") or 0.0)
            rank_bonus = max(0.0, 12.0 - rank_idx) * 0.4
            pts = vote + rank_bonus

            if key not in pool:
                name = str(rec.get("title") or rec.get("name") or rec.get("original_title") or rec.get("original_name") or "")
                rel = str(rec.get("release_date") or rec.get("first_air_date") or "")
                year = rel[:4] if len(rel) >= 4 else ""
                poster_path = rec.get("poster_path")
                pool[key] = {
                    "tmdb_id": int(rec_tid),
                    "media_type": mtype,
                    "name": name,
                    "year": year,
                    "poster": f"{TMDB_IMG_BASE}{poster_path}" if poster_path else "",
                    "rating": f"{vote:.1f}" if vote > 0 else "",
                    "score": pts,
                    "because_of": [seed["title"]],
                }
            else:
                pool[key]["score"] += pts + 5.0  # Strong boost when multiple watched titles recommend it!
                if seed["title"] not in pool[key]["because_of"]:
                    pool[key]["because_of"].append(seed["title"])

    ranked = sorted(pool.values(), key=lambda x: x["score"], reverse=True)
    final: List[Dict[str, Any]] = []
    for cand in ranked:
        imdb_id = _tmdb_get_imdb_id(cand["tmdb_id"], cand["media_type"], api_key)
        if not imdb_id or imdb_id in seen_ids:
            continue
        seen_ids.add(imdb_id)
        because = " / ".join(cand["because_of"][:2])
        final.append(
            {
                "imdb_id": imdb_id,
                "name": cand["name"],
                "year": cand["year"],
                "media_type": cand["media_type"],
                "poster": cand["poster"],
                "rating": cand["rating"],
                "reason": f"כי צפית ב-{because}",
            }
        )
        if len(final) >= limit:
            break

    return final


def build_home_recommendations(
    store: HistoryStore,
    tmdb_api_key: Optional[str] = None,
    limit: int = 12,
) -> Dict[str, Any]:
    """Return personalized recommendations (TMDB if configured, else Cinemeta) + Trending."""
    effective_key = (
        (tmdb_api_key or "").strip()
        or store.get_setting("tmdb_api_key").strip()
        or os.getenv("TMDB_API_KEY", "").strip()
    )
    seen_ids = store.get_all_seen_imdb_ids()

    recs: List[Dict[str, Any]] = []
    rec_source = "cinemeta"

    if effective_key:
        recs = get_tmdb_recommendations(store, api_key=effective_key, limit=limit)
        if recs:
            rec_source = "tmdb"

    trending_movies = fetch_cinemeta_trending("movie", exclude_imdb_ids=seen_ids, limit=limit)
    trending_series = fetch_cinemeta_trending("series", exclude_imdb_ids=seen_ids, limit=8)

    if not recs:
        # Fallback: genre-boosted unseen Cinemeta titles if user has genre history, else top movies
        watched = store.get_watched_titles(limit=15)
        fav_genres: Dict[str, int] = {}
        for w in watched:
            for g in w.get("genres") or []:
                fav_genres[g] = fav_genres.get(g, 0) + 1

        if fav_genres:
            scored = []
            for item in trending_movies + trending_series:
                overlap = [g for g in item.get("genres") or [] if g in fav_genres]
                g_score = sum(fav_genres[g] for g in overlap)
                if g_score > 0:
                    copy = dict(item)
                    copy["reason"] = f"מתאים לטעם שלך ({', '.join(overlap[:2])})"
                    scored.append((g_score, copy))
            scored.sort(key=lambda x: x[0], reverse=True)
            recs = [x[1] for x in scored[:limit]]

    return {
        "has_tmdb_key": bool(effective_key),
        "recommendation_source": rec_source,
        "recommendations": recs,
        "trending_movies": trending_movies,
        "trending_series": trending_series,
    }
