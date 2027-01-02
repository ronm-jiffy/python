"""Tests for Family Memories Indexer, API endpoints, and direct local playback."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock

from fastapi.testclient import TestClient

from config import Config
from download_manager import DownloadManager
from history_store import HistoryStore
from local_media import LocalMediaIndex
from media_probe import AudioStreamInfo, MediaInfo, VideoStreamInfo
from memories_index import (
    MemoriesIndex,
    build_display_title,
    derive_collection,
    detect_is_raw,
    estimate_category,
    estimate_location,
    estimate_year_and_date,
    extract_date_from_text,
)
from playback_manager import PlaybackManager
from web_app import create_app


def _fake_probe(file_path: Path):
    name = file_path.name.lower()
    rel = str(file_path)
    tags = {}
    vcodec = "h264"
    acodec = "aac"
    dur = 180.0
    if "הדר ורון" in rel:
        tags["creation_time"] = "2016-08-18T12:00:00Z"
    elif "טובה וטוביה" in rel:
        vcodec = "mpeg2video"
        acodec = "mp2"
        tags["creation_time"] = "2022-10-30T10:00:00Z"
    elif "eilat" in name or "satil" in name:
        tags["creation_time"] = "2016-04-15T14:27:51Z"
        acodec = "pcm_s16le"
    info = MediaInfo(
        path=str(file_path),
        format_name="mp4",
        duration_sec=dur,
        size_bytes=file_path.stat().st_size,
        video=VideoStreamInfo(codec_name=vcodec, width=1920, height=1080),
        audio_streams=[AudioStreamInfo(index=1, codec_name=acodec, channels=2, is_default=True)],
    )
    return info, tags


class TestMemoriesHeuristics(unittest.TestCase):
    def test_extract_date_patterns(self) -> None:
        self.assertEqual(extract_date_from_text("סרטון חתונה ברק ורעות 28_08_14.mp4")[:2], (2014, "2014-08-28"))
        self.assertEqual(extract_date_from_text("טיול למצרים – 02-09 דצמבר 2010.mpg")[:2], (2010, "2010-12-02"))
        self.assertEqual(extract_date_from_text("2016_0414_154541_001.MOV")[:2], (2016, "2016-04-14"))
        self.assertEqual(extract_date_from_text("קליפ תומר ולירז 2013.avi")[:2], (2013, "2013"))
        self.assertEqual(extract_date_from_text("Ceremony.mkv")[0], None)

    def test_estimate_location_hebrew_and_gps(self) -> None:
        loc, country, src = estimate_location("צלילה אילת/01-SATIL_0415.MOV")
        self.assertEqual(loc, "אילת, ישראל")
        self.assertEqual(country, "ישראל")
        self.assertEqual(src, "path_inference")

        loc2, _, _ = estimate_location("לבני ורותי/מצריים 2010/טיול למצרים.mpg")
        self.assertEqual(loc2, "מצרים")

        loc3, _, _ = estimate_location("לבני ורותי/ארצות הברית/דיסק 1.mkv")
        self.assertEqual(loc3, "ארצות הברית")

        loc_gps, _, src_gps = estimate_location("clip.mov", {"location": "+29.5577+034.9519/"})
        self.assertEqual(loc_gps, "אילת, ישראל")
        self.assertEqual(src_gps, "gps_metadata")

    def test_category_collection_title_and_raw(self) -> None:
        self.assertEqual(estimate_category("חתונה ברק ורעות/סרטון.mp4"), "חתונות")
        self.assertEqual(estimate_category("לבני ורותי/בר מצווה רון/חלק1.mkv"), "בר/בת מצווה")
        self.assertEqual(estimate_category("סבתא זמירה בת 70.mp4"), "ימי הולדת ואירועים")
        self.assertEqual(estimate_category("צלילה אילת/01-SATIL.MOV", "אילת, ישראל"), "טיולים וצלילה")

        self.assertEqual(derive_collection(("לבני ורותי", "קניה", "דיסק 1-1.mkv")), "קניה")
        self.assertEqual(derive_collection(("לבני ורותי", "טובה וטוביה", "דיסק 1", "חלק 2.mkv")), "טובה וטוביה")
        self.assertEqual(derive_collection(("יעל_שנה_קליפ.mp4",)), "סרטונים בודדים")

        self.assertEqual(
            build_display_title(("לבני ורותי", "טובה וטוביה", "דיסק 1", "חלק 2.mkv"), "חלק 2", "טובה וטוביה"),
            "טובה וטוביה — דיסק 1, חלק 2",
        )
        self.assertEqual(
            build_display_title(("צלילה אילת", "01-SATIL_0415_142751_001.MOV"), "01-SATIL_0415_142751_001", "צלילה אילת"),
            "01 · SATIL",
        )

        self.assertTrue(detect_is_raw("לבני ורותי לפני עיבוד/קניה/דיסק 1.mkv", "דיסק 1"))
        self.assertTrue(detect_is_raw("צלילה אילת/stam_footage/MISTAKE.MOV", "MISTAKE"))
        self.assertFalse(detect_is_raw("לבני ורותי/קניה/דיסק 1-1.mkv", "דיסק 1-1"))

    def test_digitized_dvd_confidence(self) -> None:
        # mtime == creation_time on digitized DVD -> low confidence
        ts_2022 = 1667124000.0  # 2022-10-30
        est = estimate_year_and_date(
            "לבני ורותי/טובה וטוביה/דיסק 1/חלק 1.mkv",
            {"creation_time": "2022-10-30T10:00:00Z"},
            mtime=ts_2022,
            video_codec="mpeg2video",
        )
        self.assertEqual(est["year"], 2022)
        self.assertEqual(est["year_confidence"], "low")
        self.assertEqual(est["year_source"], "digitized_date")


class TestMemoriesIndexAndAPI(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.mem_dir = self.root / "Memories"
        self.index_path = self.root / "memories_index.json"
        self.thumbs_dir = self.root / "memories_thumbs"

        # Create sample directory tree (read-only source files)
        (self.mem_dir / "חתונה ברק ורעות").mkdir(parents=True)
        (self.mem_dir / "חתונה ברק ורעות" / "סרטון חתונה ברק ורעות  28_08_14.mp4").write_bytes(b"video1")
        (self.mem_dir / "צלילה אילת").mkdir(parents=True)
        (self.mem_dir / "צלילה אילת" / "01-SATIL_0415_142751_001.MOV").write_bytes(b"video2")
        (self.mem_dir / "צלילה אילת" / "stam_footage").mkdir(parents=True)
        (self.mem_dir / "צלילה אילת" / "stam_footage" / "MISTAKE.MOV").write_bytes(b"video3")
        # Non-video files should be ignored
        (self.mem_dir / "photo.jpg").write_bytes(b"img")
        (self.mem_dir / "peak.sfk").write_bytes(b"sfk")

        self.mem_idx = MemoriesIndex(
            memories_dir=self.mem_dir,
            index_path=self.index_path,
            thumbs_dir=self.thumbs_dir,
            probe_fn=_fake_probe,
        )

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_scan_override_and_rescan_preservation(self) -> None:
        summary = self.mem_idx.scan_and_index(generate_thumbs=False)
        self.assertEqual(summary["total_count"], 3)
        self.assertTrue(self.index_path.is_file())

        # Non-raw query hides stam_footage/MISTAKE.MOV
        q1 = self.mem_idx.query(include_raw=False)
        self.assertEqual(q1["count"], 2)
        self.assertEqual(q1["raw_count"], 1)
        self.assertIn("אילת, ישראל", q1["facets"]["locations"])

        # Edit an item and verify it survives a forced rescan
        target = next(it for it in q1["items"] if "SATIL" in it["title"])
        updated = self.mem_idx.update_item(target["id"], {"year": 2017, "location": "חוף אלמוג, אילת", "title": "צלילה לסטיל"})
        self.assertEqual(updated["year"], 2017)
        self.assertEqual(updated["year_source"], "manual")
        self.assertTrue(updated["manual_override"])

        # Force rescan -> manual edits must be preserved!
        self.mem_idx.scan_and_index(generate_thumbs=False, force_reprobe=True)
        reloaded = self.mem_idx.get_item(target["id"])
        self.assertEqual(reloaded["year"], 2017)
        self.assertEqual(reloaded["location"], "חוף אלמוג, אילת")
        self.assertEqual(reloaded["title"], "צלילה לסטיל")

    def test_fastapi_memories_endpoints(self) -> None:
        self.mem_idx.scan_and_index(generate_thumbs=False)
        store = HistoryStore(db_path=self.root / "test.db")
        lm = LocalMediaIndex(
            db_path=self.root / "test.db",
            history_store=store,
            movies_dir=self.root / "movies",
            series_dir=self.root / "series",
            thumbs_dir=self.root / "thumbs",
        )
        pm = PlaybackManager(config=Config(), history_store=store, local_media=lm)
        pm.start_playback = MagicMock(return_value={"status": "starting", "title": "mock"})
        dm = DownloadManager(config=Config(), history_store=store, local_media=lm)

        app = create_app(
            config=Config(),
            manager=pm,
            history_store=store,
            local_media=lm,
            download_manager=dm,
            memories_index=self.mem_idx,
        )
        client = TestClient(app)

        r = client.get("/api/memories")
        self.assertEqual(r.status_code, 200)
        data = r.json()
        self.assertEqual(data["count"], 2)

        r_raw = client.get("/api/memories?include_raw=true")
        self.assertEqual(r_raw.status_code, 200)
        self.assertEqual(r_raw.json()["count"], 3)

        mem_id = data["items"][0]["id"]
        r_patch = client.patch(f"/api/memories/{mem_id}", json={"year": 2015, "location": "תל אביב, ישראל"})
        self.assertEqual(r_patch.status_code, 200)
        self.assertEqual(r_patch.json()["item"]["year"], 2015)

        r_play = client.post(f"/api/memories/{mem_id}/play?resume_from_sec=45")
        self.assertEqual(r_play.status_code, 200)
        pm.start_playback.assert_called_once()
        kwargs = pm.start_playback.call_args.kwargs
        self.assertEqual(kwargs["media_type"], "memory")
        self.assertEqual(kwargs["subtitle_mode"], "none")
        self.assertEqual(kwargs["resume_from_sec"], 45.0)
        self.assertTrue(Path(kwargs["direct_local_file"]).is_file())

        # Verify separated Continue Watching in /api/home (series, movies, memories)
        store.upsert_progress(
            imdb_id="tt0944947",
            media_type="series",
            season=1,
            episode=2,
            title="Test Series",
            position_sec=120.0,
            duration_sec=3000.0,
        )
        store.upsert_progress(
            imdb_id="tt0816692",
            media_type="movie",
            title="Interstellar",
            position_sec=600.0,
            duration_sec=9000.0,
        )
        store.upsert_progress(
            imdb_id=f"mem_{mem_id}",
            media_type="memory",
            title="Family Clip",
            position_sec=50.0,
            duration_sec=180.0,
        )
        # Memories must not pollute watched titles used for movie/series recommendations
        watched_ids = [w["imdb_id"] for w in store.get_watched_titles()]
        self.assertNotIn(f"mem_{mem_id}", watched_ids)

        r_home = client.get("/api/home")
        self.assertEqual(r_home.status_code, 200)
        h = r_home.json()
        self.assertEqual(len(h["continue_watching_series"]), 1)
        self.assertEqual(len(h["continue_watching_movies"]), 1)
        self.assertEqual(len(h["continue_watching_memories"]), 1)
        self.assertEqual(h["continue_watching_memories"][0]["memory_id"], mem_id)
        self.assertTrue(h["continue_watching_memories"][0]["available"])


if __name__ == "__main__":
    unittest.main()
