"""100% Dry Automated Test Suite for Section 7, Section 2c & Section 4c:
- Plex-style folder isolation (`movies_dir` & `series_dir`) + safety boundary
- Local Media Index + ffprobe/Q80T validation + fallback folder scan
- Redesigned Download Torrent Race (`race_candidates_for_download`)
- Pre-download to Server with resumable `.part`, disk checks, completion webhook & local-hit cancellation
- PlaybackManager local-file fast-path & Netflix-style seek thumbnail sprite metadata
"""

from __future__ import annotations

import json
import threading
import tempfile
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import List

from config import Config
from download_manager import DownloadManager
from history_store import HistoryStore
from local_media import LocalMediaIndex, parse_media_filename
from media_probe import AudioStreamInfo, MediaInfo, VideoStreamInfo
from p2p_engine import PreparedStream, TelemetrySnapshot, race_candidates_for_download
from quality_scorer import TorrentCandidate, score_candidate

try:
    from fastapi.testclient import TestClient
    from web_app import create_app

    HAS_FASTAPI = True
except ImportError:
    HAS_FASTAPI = False


def _fake_valid_probe(path: Path) -> MediaInfo:
    return MediaInfo(
        path=str(path),
        format_name="matroska,webm",
        duration_sec=5400.0,
        size_bytes=path.stat().st_size if path.is_file() else 0,
        video=VideoStreamInfo(
            index=0,
            codec_name="hevc",
            width=3840,
            height=2160,
            pix_fmt="yuv420p10le",
            color_transfer="smpte2084",
            has_hdr10=True,
        ),
        audio_streams=[AudioStreamInfo(index=1, codec_name="eac3", channels=6, language="eng")],
    )


def _fake_av1_probe(path: Path) -> MediaInfo:
    return MediaInfo(
        path=str(path),
        format_name="matroska,webm",
        duration_sec=5400.0,
        size_bytes=path.stat().st_size if path.is_file() else 0,
        video=VideoStreamInfo(index=0, codec_name="av1", width=3840, height=2160, pix_fmt="yuv420p10le"),
        audio_streams=[AudioStreamInfo(index=1, codec_name="aac", channels=2, language="eng")],
    )


class _MockTorrServerClient:
    def __init__(self, stats_by_hash: dict) -> None:
        self.stats_by_hash = stats_by_hash
        self.removed: List[str] = []
        self.preloaded: List[str] = []

    def ping(self) -> str:
        return "MatriX.mock"

    def add_torrent(self, link: str, title: str = "", save_to_db: bool = False) -> dict:
        ih = link.split("btih:")[-1][:40].lower()
        return {"hash": ih}

    def get_torrent(self, info_hash: str) -> dict:
        return dict(self.stats_by_hash.get(info_hash.lower(), {}))

    def trigger_preload_async(self, info_hash: str, file_id: int, file_name: str = "video.mkv") -> None:
        self.preloaded.append(info_hash.lower())

    def remove_torrent(self, info_hash: str) -> None:
        self.removed.append(info_hash.lower())

    def stream_url(self, info_hash: str, file_id: int, file_name: str = "video.mkv") -> str:
        return f"http://127.0.0.1:8090/stream/{file_name}?link={info_hash}&index={file_id}&play"


class TestLocalMediaAndDownloadsDry(unittest.TestCase):
    def test_plex_filename_parsing(self) -> None:
        m = parse_media_filename(Path("/mnt/ext/movies/Inception (2010) [tt1375666]/Inception.2010.2160p.HDR10.mkv"))
        self.assertEqual(m["media_type"], "movie")
        self.assertEqual(m["imdb_id"], "tt1375666")
        self.assertEqual(m["year"], "2010")
        self.assertEqual(m["title_norm"], "inception")

        s = parse_media_filename(Path("/mnt/ext/series/Reacher [tt9288030]/Season 01/Reacher - S01E05.mkv"), "series")
        self.assertEqual(s["media_type"], "series")
        self.assertEqual(s["imdb_id"], "tt9288030")
        self.assertEqual(s["season"], 1)
        self.assertEqual(s["episode"], 5)
        self.assertEqual(s["title_norm"], "reacher")

    def test_folder_isolation_safety_and_validation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            movies = root / "smart-media" / "movies"
            series = root / "smart-media" / "series"
            personal = root / "personal-photos"
            movies.mkdir(parents=True)
            series.mkdir(parents=True)
            personal.mkdir(parents=True)

            personal_file = personal / "family_trip.mkv"
            personal_file.write_bytes(b"0" * 4096)

            valid_movie = movies / "Interstellar (2014) [tt0816692]" / "Interstellar (2014) [tt0816692].mkv"
            valid_movie.parent.mkdir(parents=True)
            valid_movie.write_bytes(b"1" * 8192)

            store = HistoryStore(db_path=root / "test.db")
            lm = LocalMediaIndex(
                history_store=store,
                movies_dir=movies,
                series_dir=series,
                probe_fn=_fake_valid_probe,
            )

            # Isolation boundary strictly rejects files outside mapped folders
            self.assertTrue(lm.is_within_mapped_dirs(valid_movie))
            self.assertFalse(lm.is_within_mapped_dirs(personal_file))

            # Fallback scan finds & auto-indexes the movie without touching personal_photos
            hit = lm.find_local_media(imdb_id="tt0816692", title="Interstellar", media_type="movie")
            self.assertIsNotNone(hit)
            self.assertTrue(hit["q80t_compatible"])
            self.assertEqual(hit["height"], 2160)
            self.assertEqual(hit["hdr_type"], "HDR10")

            # Deleting an entry pointing outside mapped dirs MUST NOT delete the personal file!
            ext_rec = lm.register_file(personal_file, media_type="movie", source="manual", validate=False)
            lm.delete_indexed_file(ext_rec["id"], delete_from_disk=True)
            self.assertTrue(personal_file.is_file(), "Personal file outside mapped dirs must NEVER be deleted!")

            # AV1 file must be rejected as Q80T-incompatible
            lm_av1 = LocalMediaIndex(
                history_store=store,
                movies_dir=movies,
                series_dir=series,
                probe_fn=_fake_av1_probe,
            )
            av1_file = movies / "BadAV1 [tt9999999].mkv"
            av1_file.write_bytes(b"2" * 4096)
            rec_av1 = lm_av1.register_file(av1_file, imdb_id="tt9999999", media_type="movie", validate=True)
            self.assertFalse(rec_av1["q80t_compatible"])
            self.assertIn("AV1", rec_av1["incompat_reason"])
            self.assertIsNone(lm_av1.find_local_media(imdb_id="tt9999999", scan_if_missing=False))

    def test_disconnected_drive_and_space_guard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            store = HistoryStore(db_path=root / "test.db")
            lm = LocalMediaIndex(
                history_store=store,
                movies_dir=root / "nonexistent_mount" / "smart-media" / "movies",
                series_dir=root / "nonexistent_mount" / "smart-media" / "series",
                min_free_gb=10.0,
            )
            ok, reason, _ = lm.check_space_for_download("movie", 5 * 1024 ** 3)
            self.assertFalse(ok)
            self.assertIn("אינו זמין", reason)

            # Valid folder, absurdly large file size -> rejected for space reserve
            movies = root / "movies"
            movies.mkdir()
            lm2 = LocalMediaIndex(history_store=store, movies_dir=movies, series_dir=movies, min_free_gb=10.0)
            ok2, reason2, _ = lm2.check_space_for_download("movie", 10 ** 16)
            self.assertFalse(ok2)
            self.assertIn("מקום פנוי", reason2)

    def test_download_max_size_gb_and_fit_free_space_filtering(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            movies = root / "movies"
            series = root / "series"
            movies.mkdir()
            series.mkdir()

            store = HistoryStore(db_path=root / "test.db")
            lm = LocalMediaIndex(
                history_store=store,
                movies_dir=movies,
                series_dir=series,
                min_free_gb=0.01,
                probe_fn=_fake_valid_probe,
            )
            lm.min_free_gb = 0.01
            captured = {}

            def fake_race(ranked_candidates, **_kw):
                captured["hashes"] = [s.candidate.info_hash for s in ranked_candidates]
                raise RuntimeError("stop-after-capture")

            dm = DownloadManager(
                config=Config(),
                history_store=store,
                local_media=lm,
                ts_client=_MockTorrServerClient({}),  # type: ignore[arg-type]
                race_fn=fake_race,
                generate_thumbs_on_complete=False,
            )

            huge_bytes = 10 ** 16  # Definitely larger than any disk
            small_bytes = 500 * 1024 * 1024  # 0.5 GB
            cands = [
                {"title": "Movie.Remux.Huge.mkv", "info_hash": "1" * 40, "size_bytes": huge_bytes, "seeders": 100},
                {"title": "Movie.WebDL.Small.mkv", "info_hash": "2" * 40, "size_bytes": small_bytes, "seeders": 40},
            ]

            # 1. Default call with huge top pick -> rejects AND informs user that a smaller version fits!
            with self.assertRaises(ValueError) as ctx:
                dm.start_download(title="TestMovie", imdb_id="tt1111111", candidates=cands, media_type="movie")
            self.assertIn("גרסאות קטנות יותר", str(ctx.exception))
            self.assertIn("fit_free_space=true", str(ctx.exception))

            # 2. Retry with fit_free_space=True -> automatically filters to small candidate!
            res = dm.start_download(
                title="TestMovie",
                imdb_id="tt1111111",
                candidates=cands,
                media_type="movie",
                fit_free_space=True,
            )
            self.assertFalse(res["already_local"])
            self.assertEqual(res["job"]["total_bytes"], small_bytes)
            time.sleep(0.2)
            self.assertEqual(captured.get("hashes"), ["2" * 40])

            # 3. max_size_gb=0.1 -> rejects cleanly and reports smallest available size
            with self.assertRaises(ValueError) as ctx2:
                dm.start_download(
                    title="TestMovie2",
                    imdb_id="tt2222222",
                    candidates=cands,
                    media_type="movie",
                    max_size_gb=0.1,
                )
            self.assertIn("הגרסה הקטנה ביותר", str(ctx2.exception))

    def test_active_download_detection_and_playback_stop_preserves_download_swarm(self) -> None:
        from playback_manager import PlaybackManager

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            movies = root / "movies"
            series = root / "series"
            movies.mkdir()
            series.mkdir()

            store = HistoryStore(db_path=root / "test.db")
            lm = LocalMediaIndex(history_store=store, movies_dir=movies, series_dir=series, probe_fn=_fake_valid_probe)
            active_ih = "f" * 40
            mock_ts = _MockTorrServerClient(
                {
                    active_ih: {
                        "active_peers": 6,
                        "connected_seeders": 4,
                        "download_speed": 4_000_000,
                        "file_stats": [{"id": 1, "path": "Odyssey.2026.2160p.mkv", "length": 10_000_000_000}],
                    }
                }
            )
            dm = DownloadManager(
                config=Config(),
                history_store=store,
                local_media=lm,
                ts_client=mock_ts,  # type: ignore[arg-type]
                generate_thumbs_on_complete=False,
            )

            # Seed an active downloading job directly in DB + active hash map
            with dm._connect() as conn:
                conn.execute(
                    """
                    INSERT INTO download_jobs (
                        job_id, imdb_id, title, media_type, status, info_hash, source_title,
                        total_bytes, downloaded_bytes, speed_bps, created_at, updated_at
                    ) VALUES ('job_act1', 'tt33764258', 'The Odyssey', 'movie', 'downloading', ?, 'Odyssey.2026.2160p.mkv',
                              10000000000, 4500000000, 4000000, ?, ?)
                    """,
                    (active_ih, time.time(), time.time()),
                )
            dm._active_hashes["job_act1"] = active_ih

            hit = dm.find_active_download("tt33764258", media_type="movie")
            self.assertIsNotNone(hit)
            self.assertEqual(hit["pct"], 45.0)
            self.assertTrue(dm.is_hash_active_in_download(active_ih))

            # Verify PlaybackManager cleanup NEVER removes a hash owned by an active download!
            pm = PlaybackManager(config=Config(tv_ip=""), history_store=store, local_media=lm, download_manager=dm)
            pm.ts_client = mock_ts  # type: ignore[assignment]
            pm._active_hash = active_ih
            pm._active_hash_shared_with_download = True
            pm._cleanup_resources(stop_tv=False)
            self.assertNotIn(active_ih, mock_ts.removed, "Stop playback must NOT drop an active download's torrent!")

    def test_redesigned_download_torrent_race_accepts_steady_swarm_and_drops_losers(self) -> None:
        h_dead = "a" * 40
        h_slow_ok = "b" * 40
        h_other = "c" * 40
        cands = [
            score_candidate(TorrentCandidate("Movie.2160p.mkv", h_dead, size_bytes=12_000_000_000, seeders=50)),
            score_candidate(TorrentCandidate("Movie.2160p.HDR10.mkv", h_slow_ok, size_bytes=10_000_000_000, seeders=18)),
            score_candidate(TorrentCandidate("Movie.1080p.mkv", h_other, size_bytes=4_000_000_000, seeders=5)),
        ]
        mock_ts = _MockTorrServerClient(
            {
                h_dead: {"active_peers": 0, "download_speed": 0, "preloaded_bytes": 0, "file_stats": []},
                h_slow_ok: {
                    "active_peers": 4,
                    "connected_seeders": 3,
                    "download_speed": 450_000,  # ~3.6 Mbps (too slow for 4K live stream, great for pre-download!)
                    "preloaded_bytes": 2 * 1024 * 1024,
                    "file_stats": [{"id": 1, "path": "Movie.2160p.HDR10.mkv", "length": 10_000_000_000}],
                },
                h_other: {"active_peers": 0, "download_speed": 0, "preloaded_bytes": 0, "file_stats": []},
            }
        )
        winner = race_candidates_for_download(
            ranked_candidates=cands,
            client=mock_ts,  # type: ignore[arg-type]
            probe_timeout_sec=3.0,
            poll_interval_sec=0.05,
        )
        self.assertEqual(winner.info_hash, h_slow_ok)
        # Both losing torrents must be removed from TorrServer RAM immediately!
        self.assertIn(h_dead, mock_ts.removed)
        self.assertIn(h_other, mock_ts.removed)
        self.assertNotIn(h_slow_ok, mock_ts.removed)

    def test_resumable_download_completion_webhook_and_local_cancel(self) -> None:
        payload_bytes = b"MOCK_4K_HDR10_MKV_DATA_" * 10000  # ~230 KB
        total_len = len(payload_bytes)
        state = {"requests": 0, "ranges": [], "webhook_received": []}

        class _FlakyRangeHandler(BaseHTTPRequestHandler):
            def log_message(self, *_a):
                pass

            def do_GET(self):
                state["requests"] += 1
                rng = self.headers.get("Range", "")
                state["ranges"].append(rng)
                start = 0
                if rng.startswith("bytes="):
                    start = int(rng.split("=", 1)[1].split("-", 1)[0] or 0)
                if start > 0:
                    self.send_response(206)
                    self.send_header("Content-Range", f"bytes {start}-{total_len - 1}/{total_len}")
                else:
                    self.send_response(200)
                remaining = payload_bytes[start:]
                self.send_header("Content-Length", str(len(remaining)))
                self.end_headers()
                # Deliberately drop connection midway on the 1st request to test `.part` Range resume!
                if state["requests"] == 1:
                    self.wfile.write(remaining[: len(remaining) // 2])
                else:
                    self.wfile.write(remaining)

            def do_POST(self):
                length = int(self.headers.get("Content-Length") or 0)
                body = self.rfile.read(length).decode("utf-8")
                state["webhook_received"].append(json.loads(body))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(b'{"ok":true}')

        srv = HTTPServer(("127.0.0.1", 0), _FlakyRangeHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()

        try:
            with tempfile.TemporaryDirectory() as tmp:
                root = Path(tmp)
                movies = root / "movies"
                series = root / "series"
                movies.mkdir()
                series.mkdir()

                store = HistoryStore(db_path=root / "test.db")
                lm = LocalMediaIndex(
                    history_store=store,
                    movies_dir=movies,
                    series_dir=series,
                    min_free_gb=0.01,
                    probe_fn=_fake_valid_probe,
                )
                lm.min_free_gb = 0.01
                mock_ts = _MockTorrServerClient({})

                def fake_race(**_kw):
                    return PreparedStream(
                        info_hash="d" * 40,
                        file_id=1,
                        file_name="The.Odyssey.2026.2160p.HDR10.mkv",
                        file_size_bytes=total_len,
                        stream_url=f"http://127.0.0.1:{port}/stream/odyssey.mkv",
                        telemetry=TelemetrySnapshot(info_hash="d" * 40, title="The Odyssey"),
                    )

                cfg = Config(notify_webhook_url=f"http://127.0.0.1:{port}/webhook")
                dm = DownloadManager(
                    config=cfg,
                    history_store=store,
                    local_media=lm,
                    ts_client=mock_ts,  # type: ignore[arg-type]
                    race_fn=fake_race,
                    generate_thumbs_on_complete=False,
                )

                start_res = dm.start_download(
                    title="The Odyssey",
                    imdb_id="tt2026000",
                    candidates=[{"title": "Odyssey", "info_hash": "d" * 40, "size_bytes": total_len, "seeders": 10}],
                    media_type="movie",
                    year="2026",
                )
                self.assertFalse(start_res["already_local"])
                job_id = start_res["job"]["job_id"]

                # Wait for download + retry resume + validation to finish
                deadline = time.time() + 10.0
                final_job = None
                while time.time() < deadline:
                    final_job = dm.get_job(job_id)
                    if final_job and final_job["status"] in ("completed", "error"):
                        break
                    time.sleep(0.1)

                assert final_job is not None
                self.assertEqual(final_job["status"], "completed", f"Unexpected error: {final_job.get('error')}")
                self.assertGreaterEqual(state["requests"], 2, "Must have resumed via Range after mid-stream drop!")
                self.assertTrue(any(r.startswith("bytes=") for r in state["ranges"]))

                saved_file = Path(final_job["target_path"])
                self.assertTrue(saved_file.is_file())
                self.assertEqual(saved_file.read_bytes(), payload_bytes)
                self.assertFalse(saved_file.with_suffix(".mkv.part").exists())
                # TorrServer RAM cleared after download
                self.assertIn("d" * 40, mock_ts.removed)
                # Webhook completion notification fired
                self.assertEqual(len(state["webhook_received"]), 1)
                self.assertEqual(state["webhook_received"][0]["event"], "download_completed")

                # Second download attempt for same movie MUST detect local file and cancel P2P!
                second = dm.start_download(
                    title="The Odyssey",
                    imdb_id="tt2026000",
                    candidates=[{"title": "Odyssey", "info_hash": "e" * 40, "size_bytes": total_len, "seeders": 50}],
                    media_type="movie",
                )
                self.assertTrue(second["already_local"])
                self.assertEqual(second["local_media"]["imdb_id"], "tt2026000")
        finally:
            srv.shutdown()
            srv.server_close()

    @unittest.skipUnless(HAS_FASTAPI, "FastAPI not installed in local environment")
    def test_local_storage_downloads_and_mcp_endpoints_dry(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            movies = root / "movies"
            series = root / "series"
            thumbs = root / "thumbs"
            movies.mkdir()
            series.mkdir()
            thumbs.mkdir()

            sample_mkv = movies / "Dune (2021) [tt1160419].mkv"
            sample_mkv.write_bytes(b"X" * 4096)

            store = HistoryStore(db_path=root / "test.db")
            lm = LocalMediaIndex(
                history_store=store,
                movies_dir=movies,
                series_dir=series,
                thumbs_dir=thumbs,
                probe_fn=_fake_valid_probe,
            )
            app = create_app(config=Config(tv_ip=""), history_store=store, local_media=lm)
            client = TestClient(app)

            # Storage & scan
            r_st = client.get("/api/local/storage")
            self.assertEqual(r_st.status_code, 200)
            self.assertTrue(r_st.json()["movies"]["accessible"])

            r_scan = client.post("/api/local/scan", json={"force": False})
            self.assertEqual(r_scan.status_code, 200)
            self.assertEqual(r_scan.json()["summary"]["added"], 1)

            r_lib = client.get("/api/local/library")
            self.assertEqual(r_lib.status_code, 200)
            items = r_lib.json()["items"]
            self.assertEqual(len(items), 1)
            mid = items[0]["id"]

            # Simulated thumbnail sprite sheet + metadata endpoints
            (thumbs / f"media_{mid}.jpg").write_bytes(b"\xff\xd8\xff\xd9")
            (thumbs / f"media_{mid}.json").write_text(
                json.dumps({"media_id": mid, "interval_sec": 30, "tile_width": 160, "tile_height": 90, "cols": 10, "rows": 1, "count": 1}),
                encoding="utf-8",
            )
            r_tm = client.get(f"/api/local/thumbs/{mid}")
            self.assertEqual(r_tm.status_code, 200)
            self.assertEqual(r_tm.json()["image_url"], f"/api/local/thumbs/{mid}.jpg")
            r_tj = client.get(f"/api/local/thumbs/{mid}.jpg")
            self.assertEqual(r_tj.status_code, 200)

            # Downloads list & local-already-exists fast return
            r_dl = client.post(
                "/api/downloads",
                json={"title": "Dune", "imdb_id": "tt1160419", "media_type": "movie", "candidates": []},
            )
            self.assertEqual(r_dl.status_code, 200)
            self.assertTrue(r_dl.json()["already_local"])

            # MCP list_local_library & get_downloads tools
            r_mcp = client.post(
                "/mcp",
                json={
                    "jsonrpc": "2.0",
                    "id": 99,
                    "method": "tools/call",
                    "params": {"name": "list_local_library", "arguments": {"media_type": "movie"}},
                },
            )
            self.assertEqual(r_mcp.status_code, 200)
            self.assertEqual(r_mcp.json()["result"]["structuredContent"]["count"], 1)


if __name__ == "__main__":
    unittest.main()
