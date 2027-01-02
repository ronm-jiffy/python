"""Unit tests for Wizdom Hebrew subtitles and TorrentsDB resilient backup indexer."""

from __future__ import annotations

import io
import json
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from media_search import fetch_all_torrent_streams, parse_torrentio_stream
from quality_scorer import TorrentCandidate
from subtitles import (
    SubtitleCandidate,
    download_subtitle,
    fetch_all_subtitles,
    fetch_wizdom_subtitles,
)


class _FakeResponse:
    def __init__(self, body: bytes) -> None:
        self._body = body

    def read(self) -> bytes:
        return self._body

    def __enter__(self) -> "_FakeResponse":
        return self

    def __exit__(self, *_a) -> None:
        return None


class TestWizdomAndTorrentsDB(unittest.TestCase):
    def test_wizdom_parse_and_priority_boost(self) -> None:
        payload = json.dumps(
            [
                {"id": 1001, "versioname": "The.Matrix.1999.2160p.BluRay.x265-Tigole", "score": 0},
                {"id": 1002, "versioname": "The.Matrix.1999.DVDRip.XviD", "score": 0},
            ]
        ).encode("utf-8")

        with patch("subtitles.urllib.request.urlopen", return_value=_FakeResponse(payload)) as mock_open:
            subs = fetch_wizdom_subtitles(
                imdb_id="tt0133093",
                media_type="movie",
                release_hint="The Matrix (1999) 2160p BluRay x265 Tigole",
            )
            called_url = mock_open.call_args[0][0].full_url
            self.assertIn("wizdom.xyz/api/search", called_url)
            self.assertIn("imdb=tt0133093", called_url)

        self.assertEqual(len(subs), 2)
        self.assertEqual(subs[0].sub_id, "wizdom_1001")
        self.assertEqual(subs[0].source, "wizdom")
        self.assertEqual(subs[0].url, "https://wizdom.xyz/api/files/sub/1001")
        self.assertGreater(subs[0].score, subs[1].score)

    def test_download_subtitle_unpacks_wizdom_zip(self) -> None:
        srt_text = "1\n00:00:01,000 --> 00:00:03,000\n?שלום עולם\n"
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("__MACOSX/._ignore.srt", b"junk")
            zf.writestr("The.Matrix.1999.srt", srt_text.encode("utf-8"))
        zip_bytes = buf.getvalue()

        cand = SubtitleCandidate(
            sub_id="wizdom_1001",
            lang="heb",
            url="https://wizdom.xyz/api/files/sub/1001",
            source="wizdom",
            release_name="The.Matrix.1999.BluRay",
        )
        with tempfile.TemporaryDirectory() as tmp:
            with patch("subtitles.urllib.request.urlopen", return_value=_FakeResponse(zip_bytes)):
                out_path = download_subtitle(cand, dest_dir=Path(tmp), filename_stem="tt0133093")
            self.assertTrue(out_path.is_file())
            content = out_path.read_text(encoding="utf-8")
            self.assertIn("שלום עולם", content)
            self.assertNotIn("junk", content)

    def test_fetch_all_subtitles_merges_and_survives_partial_failure(self) -> None:
        wiz = [
            SubtitleCandidate("wizdom_1", "heb", "https://wizdom.xyz/api/files/sub/1", source="wizdom", release_name="Wiz.BluRay", score=25.0)
        ]
        osv3 = [
            SubtitleCandidate("os_1", "heb", "https://opensubtitles/1.srt", source="opensubtitles_v3", release_name="OS.BluRay", score=20.0),
            SubtitleCandidate("os_2", "eng", "https://opensubtitles/2.srt", source="opensubtitles_v3", release_name="OS.Eng", score=22.0),
        ]
        with patch("subtitles.fetch_wizdom_subtitles", return_value=wiz), patch(
            "subtitles.fetch_opensubtitles_v3", return_value=osv3
        ):
            merged = fetch_all_subtitles("tt0133093", languages=("heb", "eng"))
        self.assertEqual([c.sub_id for c in merged], ["wizdom_1", "os_1", "os_2"])

        # If OpenSubtitles fails, Wizdom still succeeds
        with patch("subtitles.fetch_wizdom_subtitles", return_value=wiz), patch(
            "subtitles.fetch_opensubtitles_v3", side_effect=RuntimeError("OS down")
        ):
            fallback = fetch_all_subtitles("tt0133093", languages=("heb",))
        self.assertEqual(len(fallback), 1)
        self.assertEqual(fallback[0].source, "wizdom")

    def test_torrentsdb_parse_and_parallel_dedup_fallback(self) -> None:
        sample_tdb = {
            "name": "TorrentsDB\n2160p",
            "title": "The Matrix [1999 WEB-DL 2160p HDR10]\n👤 253 💾 18.45 GB ⚙️ knaben",
            "infoHash": "61065EA115B7CC3E8DB9FB5AB1F6F327F08BD1C9",
            "fileIdx": 0,
        }
        parsed = parse_torrentio_stream(sample_tdb, default_provider="TorrentsDB")
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed.seeders, 253)
        self.assertEqual(parsed.info_hash, "61065ea115b7cc3e8db9fb5ab1f6f327f08bd1c9")

        ih_shared = "a" * 40
        ih_only_tdb = "b" * 40
        c_pri = [
            TorrentCandidate("Movie.2160p.mkv", ih_shared, 0, size_bytes=10_000, seeders=20, provider="1337x")
        ]
        c_bak = [
            TorrentCandidate("Movie.2160p.mkv", ih_shared, 0, size_bytes=10_000, seeders=85, provider="knaben"),
            TorrentCandidate("Movie.1080p.mkv", ih_only_tdb, 0, size_bytes=5_000, seeders=40, provider="TorrentsDB"),
        ]

        merged = fetch_all_torrent_streams(
            "tt0133093",
            primary_fn=lambda *_a, **_kw: c_pri,
            backup_fn=lambda *_a, **_kw: c_bak,
        )
        self.assertEqual(len(merged), 2)
        by_hash = {c.info_hash: c for c in merged}
        self.assertEqual(by_hash[ih_shared].seeders, 85)  # keeps higher seeder count
        self.assertIn(ih_only_tdb, by_hash)

        # If Torrentio is completely down, TorrentsDB keeps playback working!
        def fail_primary(*_a, **_kw):
            raise RuntimeError("Torrentio 503")

        resilient = fetch_all_torrent_streams(
            "tt0133093",
            primary_fn=fail_primary,
            backup_fn=lambda *_a, **_kw: c_bak,
        )
        self.assertEqual(len(resilient), 2)


if __name__ == "__main__":
    unittest.main()
