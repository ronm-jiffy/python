"""Unit and API tests for Phase 5: Continue Watching, Stremio Sync, and Recommendations."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

PROJECT_DIR = Path(__file__).resolve().parent.parent
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

from config import Config
from history_store import HistoryStore
from playback_manager import PlaybackManager
from recommendations import build_home_recommendations, clear_recommendation_cache, get_tmdb_recommendations
from stremio_sync import parse_stremio_library_item, sync_stremio_to_store


class TestHistoryStoreAndStremio(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.store = HistoryStore(Path(self.tmpdir.name) / "test.db")

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_continue_watching_and_next_episode(self):
        # Movie watched halfway -> appears in Continue Watching
        self.store.upsert_progress(
            imdb_id="tt1375666",
            title="Inception",
            media_type="movie",
            position_sec=3600,
            duration_sec=8880,
            updated_at=2000.0,
        )
        # Series episode completed (>92%) -> auto-synthesizes Next Episode S01E03!
        self.store.upsert_progress(
            imdb_id="tt0903747",
            title="Breaking Bad",
            media_type="series",
            season=1,
            episode=2,
            position_sec=2800,
            duration_sec=2900,
            updated_at=3000.0,
        )
        # Completed movie -> should NOT appear in Continue Watching
        self.store.upsert_progress(
            imdb_id="tt0816692",
            title="Interstellar",
            media_type="movie",
            position_sec=9900,
            duration_sec=10100,
            updated_at=1000.0,
        )

        cw = self.store.get_continue_watching()
        self.assertEqual(len(cw), 2)
        self.assertEqual(cw[0]["imdb_id"], "tt0903747")
        self.assertTrue(cw[0]["is_next_episode"])
        self.assertEqual(cw[0]["season"], 1)
        self.assertEqual(cw[0]["episode"], 3)
        self.assertEqual(cw[1]["imdb_id"], "tt1375666")
        self.assertAlmostEqual(cw[1]["progress_pct"], 40.5, places=1)

        # Dismiss Inception -> only Breaking Bad next episode remains
        self.store.dismiss_item("tt1375666", "movie")
        cw2 = self.store.get_continue_watching()
        self.assertEqual(len(cw2), 1)
        self.assertEqual(cw2[0]["imdb_id"], "tt0903747")

    def test_stremio_library_parsing_and_sync(self):
        raw_items = [
            {
                "_id": "tt1981677",
                "type": "movie",
                "name": "Pitch Perfect",
                "year": "2012",
                "poster": "https://img/pp.jpg",
                "removed": False,
                "state": {
                    "timeOffset": 1800000,  # 30 min
                    "duration": 6720000,    # 112 min
                    "timesWatched": 0,
                    "lastWatched": "2026-12-27T18:00:00.000Z",
                },
            },
            {
                "_id": "tt0944947",
                "type": "series",
                "name": "Game of Thrones",
                "removed": False,
                "state": {
                    "video_id": "tt0944947:3:9",
                    "timeOffset": 3000000,
                    "duration": 3100000,
                    "timesWatched": 1,
                    "flaggedWatched": 1,
                    "lastWatched": "2026-12-26T20:00:00.000Z",
                },
            },
            {
                "_id": "tt9999999",
                "type": "movie",
                "name": "Never Watched",
                "removed": False,
                "state": {"timeOffset": 0, "duration": 0, "timesWatched": 0},
            },
        ]

        parsed_movie = parse_stremio_library_item(raw_items[0])
        self.assertIsNotNone(parsed_movie)
        assert parsed_movie is not None
        self.assertEqual(parsed_movie["position_sec"], 1800.0)
        self.assertFalse(parsed_movie["completed"])

        parsed_series = parse_stremio_library_item(raw_items[1])
        self.assertIsNotNone(parsed_series)
        assert parsed_series is not None
        self.assertEqual(parsed_series["season"], 3)
        self.assertEqual(parsed_series["episode"], 9)
        self.assertTrue(parsed_series["completed"])

        self.assertIsNone(parse_stremio_library_item(raw_items[2]))

        with patch("stremio_sync.fetch_stremio_library", return_value=raw_items):
            summary = sync_stremio_to_store(self.store, auth_key="fake-auth-key")
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["imported_in_progress"], 1)
        self.assertEqual(summary["imported_completed"], 1)
        self.assertEqual(summary["skipped"], 1)

    def test_tmdb_recommendations_aggregate_and_exclude_seen(self):
        clear_recommendation_cache()
        self.store.upsert_progress(imdb_id="tt1375666", title="Inception", media_type="movie", completed=True)
        self.store.upsert_progress(imdb_id="tt0816692", title="Interstellar", media_type="movie", completed=True)

        def fake_tmdb(path, api_key, params=None, timeout=8.0):
            if path == "find/tt1375666":
                return {"movie_results": [{"id": 27205}]}
            if path == "find/tt0816692":
                return {"movie_results": [{"id": 157336}]}
            if path == "movie/27205/recommendations":
                return {
                    "results": [
                        {"id": 157336, "title": "Interstellar", "vote_average": 8.4, "release_date": "2014-11-05"},
                        {"id": 11324, "title": "שאטר איילנד", "vote_average": 8.2, "release_date": "2010-02-14", "poster_path": "/si.jpg"},
                    ]
                }
            if path == "movie/157336/recommendations":
                return {
                    "results": [
                        {"id": 11324, "title": "שאטר איילנד", "vote_average": 8.2, "release_date": "2010-02-14", "poster_path": "/si.jpg"},
                        {"id": 603, "title": "מטריקס", "vote_average": 8.2, "release_date": "1999-03-31", "poster_path": "/mx.jpg"},
                    ]
                }
            if path == "movie/157336/external_ids":
                return {"imdb_id": "tt0816692"}
            if path == "movie/11324/external_ids":
                return {"imdb_id": "tt1130884"}
            if path == "movie/603/external_ids":
                return {"imdb_id": "tt0133093"}
            return {}

        with patch("recommendations._tmdb_request", side_effect=fake_tmdb):
            recs = get_tmdb_recommendations(self.store, api_key="test-key", limit=5)

        # Interstellar (already watched) must be excluded; Shutter Island recommended by BOTH seeds ranks #1
        imdb_ids = [r["imdb_id"] for r in recs]
        self.assertNotIn("tt0816692", imdb_ids)
        self.assertEqual(imdb_ids[0], "tt1130884")
        self.assertIn("כי צפית ב-", recs[0]["reason"])

    def test_typo_tolerant_search_ranks_famous_movie_above_obscure_typo_clone(self):
        from media_search import MediaTitle, search_titles

        fake_imdb = [
            (MediaTitle(imdb_id="tt4168808", name="Interstelar", year="2014", media_type="movie"), 82906),
            (MediaTitle(imdb_id="tt0816692", name="Interstellar", year="2014", media_type="movie", poster="https://p"), 172),
        ]
        with patch("media_search._http_get_json", return_value={"metas": []}), patch(
            "media_search.search_imdb_suggestions", return_value=fake_imdb
        ):
            results = search_titles("interstelar", media_type="movie")

        self.assertEqual(results[0].imdb_id, "tt0816692")
        self.assertEqual(results[0].name, "Interstellar")

    def test_torrent_health_memory_penalizes_crash_and_boosts_reliable(self):
        bad_hash = "a" * 40
        slow_hash = "b" * 40
        good_hash = "c" * 40
        self.store.record_torrent_outcome(bad_hash, "crash", reason="TV ERROR_OCCURRED")
        self.store.record_torrent_outcome(slow_hash, "fail_fast", reason="Low speed")
        self.store.record_torrent_outcome(good_hash, "success", reason="Played smoothly >= 60s")

        hmap = self.store.get_torrent_health_map([bad_hash, slow_hash, good_hash])
        self.assertEqual(hmap[bad_hash]["score_delta"], -40.0)
        self.assertEqual(hmap[bad_hash]["kind"], "bad")
        self.assertEqual(hmap[slow_hash]["score_delta"], -15.0)
        self.assertEqual(hmap[good_hash]["score_delta"], 15.0)
        self.assertEqual(hmap[good_hash]["kind"], "good")

    def test_resolve_series_episode_status_caught_up_upcoming_and_season_rollover(self):
        from datetime import datetime, timezone
        from media_search import resolve_series_episode_status

        fake_meta = {
            "released": "2025-03-30T00:00:00.000Z",
            "videos": [
                {"season": 1, "episode": 1, "released": "2025-03-30T00:00:00.000Z", "title": "Pilot"},
                {"season": 1, "episode": 2, "released": "2025-04-06T00:00:00.000Z", "title": "Finale"},
                {"season": 2, "episode": 1, "released": "2026-10-01T00:00:00.000Z", "title": "Return"},
                {"season": 2, "episode": 2, "released": "2027-02-15T00:00:00.000Z", "title": "Future Ep"},
            ],
        }
        now = datetime(2026, 12, 28, tzinfo=timezone.utc)

        # Finished S01E02 -> rolls over cleanly to S02E01 (already aired!)
        st_roll = resolve_series_episode_status(fake_meta, 1, 2, is_completed=True, now=now)
        self.assertTrue(st_roll["available"])
        self.assertEqual((st_roll["season"], st_roll["episode"]), (2, 1))
        self.assertEqual(st_roll["release_date"], "01/10/2026")

        # Finished S02E01 -> S02E02 is in the future (upcoming -> greyed out!)
        st_up = resolve_series_episode_status(fake_meta, 2, 1, is_completed=True, now=now)
        self.assertFalse(st_up["available"])
        self.assertTrue(st_up["upcoming"])
        self.assertEqual(st_up["release_date"], "15/02/2027")

        # Finished S02E02 -> caught up (no more episodes -> greyed out!)
        st_done = resolve_series_episode_status(fake_meta, 2, 2, is_completed=True, now=now)
        self.assertFalse(st_done["available"])
        self.assertTrue(st_done["caught_up"])

    def test_rewatch_and_torrent_cache_in_continue_watching(self):
        from history_store import extract_release_group

        self.assertEqual(extract_release_group("MobLand.S01E09.2160p.WEB-DL.DDP5.1.H.265-FLUX.mkv"), "FLUX")

        # 1. Previously completed 2-season series (S02E08 done earlier)
        self.store.upsert_progress(
            imdb_id="tt9288030",
            title="Reacher",
            media_type="series",
            season=2,
            episode=8,
            position_sec=2900.0,
            duration_sec=3000.0,
            completed=True,
            times_watched=1,
            updated_at=1000.0,
        )

        # 2. User starts REWATCHING S01E01 with a working torrent
        saved_torrent = {
            "info_hash": "a" * 40,
            "title": "Reacher.S01E01.2160p.AMZN.WEB-DL.DDP5.1.H.265-NTb.mkv",
            "size_bytes": 6 * 1024 ** 3,
            "provider": "TorrentGalaxy",
        }
        self.store.upsert_progress(
            imdb_id="tt9288030",
            title="Reacher",
            media_type="series",
            season=1,
            episode=1,
            position_sec=420.0,
            duration_sec=3000.0,
            last_info_hash="a" * 40,
            last_torrent=saved_torrent,
            source="local",
            updated_at=2000.0,
        )

        cw = self.store.get_continue_watching()
        self.assertEqual(len(cw), 1)
        self.assertEqual(cw[0]["season"], 1)
        self.assertEqual(cw[0]["episode"], 1)
        self.assertTrue(cw[0]["is_rewatch"])
        self.assertEqual(cw[0]["last_torrent"]["release_group"], "NTb")

        # Exact preferred torrent lookup for S01E01
        pref_exact = self.store.get_preferred_torrent("tt9288030", "series", 1, 1)
        self.assertIsNotNone(pref_exact)
        self.assertTrue(pref_exact["exact"])
        self.assertEqual(pref_exact["info_hash"], "a" * 40)

        # Series release-group continuity lookup for S01E02!
        pref_next = self.store.get_preferred_torrent("tt9288030", "series", 1, 2)
        self.assertIsNotNone(pref_next)
        self.assertFalse(pref_next["exact"])
        self.assertEqual(pref_next["release_group"], "NTb")

        # 3. User finishes rewatching S01E01 -> S01E02 appears as next episode (rewatch!)
        self.store.upsert_progress(
            imdb_id="tt9288030",
            title="Reacher",
            media_type="series",
            season=1,
            episode=1,
            position_sec=2850.0,
            duration_sec=3000.0,
            source="local",
            updated_at=3000.0,
        )
        cw2 = self.store.get_continue_watching()
        self.assertEqual(cw2[0]["season"], 1)
        self.assertEqual(cw2[0]["episode"], 2)
        self.assertTrue(cw2[0]["is_next_episode"])
        self.assertTrue(cw2[0]["is_rewatch"])

        # 4. Rewatching a previously completed movie puts it back in Continue Watching!
        self.store.upsert_progress(
            imdb_id="tt1375666",
            title="Inception",
            media_type="movie",
            position_sec=8800.0,
            duration_sec=8880.0,
            completed=True,
            times_watched=1,
            updated_at=1500.0,
        )
        self.store.upsert_progress(
            imdb_id="tt1375666",
            title="Inception",
            media_type="movie",
            position_sec=600.0,
            duration_sec=8880.0,
            source="local",
            updated_at=4000.0,
        )
        cw3 = self.store.get_continue_watching()
        inc = [x for x in cw3 if x["imdb_id"] == "tt1375666"][0]
        self.assertFalse(inc["completed"])
        self.assertTrue(inc["is_rewatch"])

    def test_subtitle_blank_offset_and_audio_autosync_correlation(self):
        from subtitles import (
            apply_subtitle_timing,
            correlate_speech_and_subtitles,
            is_valid_srt,
            write_blank_subtitle,
        )

        # 1. Blank SRT for Samsung Off is valid SRT with silent cue
        blank = write_blank_subtitle(Path(self.tmpdir.name) / "blank.srt")
        self.assertTrue(is_valid_srt(blank.read_text(encoding="utf-8")))

        # 2. apply_subtitle_timing supports both +delay and -advance
        src = Path(self.tmpdir.name) / "orig.srt"
        src.write_text("1\n00:00:10,000 --> 00:00:13,000\nבדיקה\n", encoding="utf-8")
        later = apply_subtitle_timing(src, Path(self.tmpdir.name) / "later.srt", base_start_sec=0.0, user_offset_sec=2.5)
        self.assertIn("00:00:12,500 --> 00:00:15,500", later.read_text(encoding="utf-8"))
        earlier = apply_subtitle_timing(src, Path(self.tmpdir.name) / "earlier.srt", base_start_sec=0.0, user_offset_sec=-1.5)
        self.assertIn("00:00:08,500 --> 00:00:11,500", earlier.read_text(encoding="utf-8"))

        # 3. Synthetic speech vs SRT cross-correlation accurately recovers +3.2s and -2.4s shifts!
        # True dialogue intervals inside window [100s, 180s]
        true_dialogue = [(105.0, 108.5), (114.0, 117.0), (123.5, 128.0), (136.0, 139.5), (149.0, 154.0), (162.0, 166.5)]
        frame_sec = 0.1
        win_start = 100.0
        n_frames = 800
        speech = [0.0] * n_frames
        for s, e in true_dialogue:
            for i in range(int((s - win_start) / frame_sec), int((e - win_start) / frame_sec)):
                if 0 <= i < n_frames:
                    speech[i] = 1.0

        # Case A: SRT cues are 3.2s TOO EARLY -> should detect offset_sec ≈ +3.2s
        early_srt = [(s - 3.2, e - 3.2) for s, e in true_dialogue]
        res_a = correlate_speech_and_subtitles(speech, early_srt, window_start_sec=win_start, frame_sec=frame_sec)
        self.assertAlmostEqual(res_a["offset_sec"], 3.2, delta=0.2)
        self.assertGreater(res_a["confidence"], 0.8)

        # Case B: SRT cues are 2.4s TOO LATE -> should detect offset_sec ≈ -2.4s
        late_srt = [(s + 2.4, e + 2.4) for s, e in true_dialogue]
        res_b = correlate_speech_and_subtitles(speech, late_srt, window_start_sec=win_start, frame_sec=frame_sec)
        self.assertAlmostEqual(res_b["offset_sec"], -2.4, delta=0.2)
        self.assertGreater(res_b["confidence"], 0.8)

    def test_long_seek_remux_pts_normalization_and_tv_awake_check(self):
        from audio_proxy import build_remux_ffmpeg_args
        from media_probe import PlaybackDecision
        import socket

        dec = PlaybackDecision(
            mode="audio_remux",
            reason="Test",
            selected_audio_index=2,
            strip_dolby_vision=True,
            copy_audio=False,
        )
        # Re-anchored 0-based stream after long seek (e.g. 0:30:25 -> 1825s):
        # MUST use -avoid_negative_ts make_zero and NOT -mpegts_copyts!
        args_reanchored = build_remux_ffmpeg_args(
            source_path="http://127.0.0.1:8090/stream/test.mkv",
            decision=dec,
            output_format="mpegts",
            start_sec=1825.0,
            output_ts_offset_sec=0.0,
        )
        self.assertIn("-avoid_negative_ts", args_reanchored)
        self.assertIn("make_zero", args_reanchored)
        self.assertNotIn("-mpegts_copyts", args_reanchored)
        self.assertIn("dovi_rpu=strip=1", args_reanchored)

        # Explicit non-zero output_ts_offset keeps -output_ts_offset + -mpegts_copyts
        args_offset = build_remux_ffmpeg_args(
            source_path="http://127.0.0.1:8090/stream/test.mkv",
            decision=dec,
            output_format="mpegts",
            start_sec=120.0,
            output_ts_offset_sec=120.0,
        )
        self.assertIn("-output_ts_offset", args_offset)
        self.assertIn("-mpegts_copyts", args_offset)

        # _is_tv_awake returns True when DLNA port 9197 responds (no false Wake-on-LAN)
        class DummySock:
            def __enter__(self): return self
            def __exit__(self, *a): return False

        with patch("socket.create_connection", return_value=DummySock()):
            self.assertTrue(PlaybackManager._is_tv_awake("10.0.1.197"))

        # Progress is preserved when ERROR_OCCURRED arrives at 0:00:00
        self.store.upsert_progress(
            imdb_id="tt33764258",
            title="The Odyssey",
            media_type="movie",
            position_sec=582.0,
            duration_sec=9774.0,
            source="local",
        )
        saved = self.store.get_item_progress("tt33764258", "movie")
        self.assertEqual(saved["position_sec"], 582.0)


try:
    from fastapi.testclient import TestClient  # type: ignore

    HAS_TESTCLIENT = True
except Exception:
    HAS_TESTCLIENT = False


@unittest.skipUnless(HAS_TESTCLIENT, "FastAPI TestClient not installed in this Python env")
class TestPhase5Endpoints(unittest.TestCase):
    def setUp(self):
        from web_app import create_app

        self.tmpdir = tempfile.TemporaryDirectory()
        self.store = HistoryStore(Path(self.tmpdir.name) / "api.db")
        self.cfg = Config(tv_ip="10.0.1.197", advertised_host="10.0.1.238")
        self.pm = PlaybackManager(config=self.cfg, history_store=self.store)
        self.app = create_app(config=self.cfg, manager=self.pm, history_store=self.store)
        self.client = TestClient(self.app)

    def tearDown(self):
        self.tmpdir.cleanup()

    def test_home_settings_and_stremio_endpoints(self):
        with patch("web_app.validate_tmdb_key", return_value=True):
            r = self.client.post("/api/settings", json={"tmdb_api_key": "fake_v3_key"})
            self.assertEqual(r.status_code, 200)
            self.assertTrue(r.json()["has_tmdb_key"])

        st = self.client.get("/api/settings").json()
        self.assertTrue(st["has_tmdb_key"])

        with patch("stremio_sync.fetch_stremio_library", return_value=[
            {
                "_id": "tt1375666",
                "type": "movie",
                "name": "Inception",
                "removed": False,
                "state": {"timeOffset": 900000, "duration": 8880000, "timesWatched": 0},
            }
        ]):
            r_sync = self.client.post("/api/stremio/sync", json={"auth_key": "abc"})
            self.assertEqual(r_sync.status_code, 200)
            self.assertEqual(r_sync.json()["imported_in_progress"], 1)

        r_json = self.client.post(
            "/api/stremio/import-json",
            json={
                "data": {
                    "library": [
                        {
                            "_id": "tt0816692",
                            "type": "movie",
                            "name": "Interstellar",
                            "removed": False,
                            "state": {"timeOffset": 2000000, "duration": 10000000, "timesWatched": 0},
                        }
                    ]
                }
            },
        )
        self.assertEqual(r_json.status_code, 200)
        self.assertEqual(r_json.json()["imported_in_progress"], 1)

        with patch(
            "web_app.create_stremio_link",
            return_value={"code": "ABCD", "link": "https://link.stremio.com/ABCD", "qrcode": "https://qr"},
        ):
            r_link = self.client.post("/api/stremio/link/create")
            self.assertEqual(r_link.status_code, 200)
            self.assertEqual(r_link.json()["code"], "ABCD")

        with patch("web_app.read_stremio_link", return_value=None):
            r_wait = self.client.post("/api/stremio/link/poll", json={"code": "ABCD"})
            self.assertEqual(r_wait.status_code, 200)
            self.assertFalse(r_wait.json()["linked"])

        with patch("web_app.read_stremio_link", return_value="linked-auth-key"), patch(
            "stremio_sync.fetch_stremio_library", return_value=[]
        ):
            r_done = self.client.post("/api/stremio/link/poll", json={"code": "ABCD"})
            self.assertEqual(r_done.status_code, 200)
            self.assertTrue(r_done.json()["linked"])

        with patch("recommendations.fetch_cinemeta_trending", return_value=[]), patch(
            "recommendations.get_tmdb_recommendations", return_value=[]
        ):
            home = self.client.get("/api/home").json()
        self.assertEqual(len(home["continue_watching"]), 2)
        self.assertEqual({x["imdb_id"] for x in home["continue_watching"]}, {"tt1375666", "tt0816692"})


if __name__ == "__main__":
    unittest.main()
