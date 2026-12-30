"""Unit and integration tests for smart-media Phase 2 (Smart Audio Proxy + Seeking)."""

from __future__ import annotations

import sys
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parent.parent
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

from audio_proxy import (
    build_remux_ffmpeg_args,
    format_dlna_time,
    parse_dlna_time,
    parse_time_seek_range,
)
from dlna_client import DLNAClient, build_didl_metadata
from media_probe import PlaybackDecision, decide_playback, parse_ffprobe_output
from media_server import MediaServer


class TestMediaProbeAndDecisions(unittest.TestCase):
    def test_eac3_passthrough_decision(self):
        payload = {
            "format": {"format_name": "matroska,webm", "duration": "7200.5", "size": "25000000000"},
            "streams": [
                {
                    "index": 0,
                    "codec_type": "video",
                    "codec_name": "hevc",
                    "width": 3840,
                    "height": 2160,
                    "color_transfer": "smpte2084",
                    "color_primaries": "bt2020",
                },
                {
                    "index": 1,
                    "codec_type": "audio",
                    "codec_name": "eac3",
                    "channels": 6,
                    "tags": {"language": "eng"},
                },
            ],
        }
        info = parse_ffprobe_output(payload, path="movie.mkv")
        decision = decide_playback(info)
        self.assertEqual(decision.mode, "passthrough")
        self.assertEqual(decision.source_audio_codec, "eac3")
        self.assertFalse(decision.dolby_vision_warning)
        self.assertTrue(info.video.has_hdr10)

    def test_dts_triggers_audio_only_remux(self):
        payload = {
            "format": {"format_name": "matroska", "duration": "5400", "size": "40000000000"},
            "streams": [
                {"index": 0, "codec_type": "video", "codec_name": "hevc", "width": 3840, "height": 2160},
                {"index": 1, "codec_type": "audio", "codec_name": "dts", "channels": 6},
            ],
        }
        info = parse_ffprobe_output(payload)
        decision = decide_playback(info)
        self.assertEqual(decision.mode, "audio_remux")
        self.assertEqual(decision.source_audio_codec, "dts")
        self.assertEqual(decision.target_audio_codec, "eac3")
        self.assertEqual(decision.target_audio_bitrate, "640k")
        self.assertEqual(decision.target_audio_channels, 6)

    def test_truehd_7_1_caps_to_6ch_eac3(self):
        payload = {
            "format": {"format_name": "matroska", "duration": "6000", "size": "60000000000"},
            "streams": [
                {"index": 0, "codec_type": "video", "codec_name": "hevc", "width": 3840, "height": 2160},
                {"index": 1, "codec_type": "audio", "codec_name": "truehd", "channels": 8},
            ],
        }
        info = parse_ffprobe_output(payload)
        decision = decide_playback(info)
        self.assertEqual(decision.mode, "audio_remux")
        self.assertEqual(decision.target_audio_channels, 6)
        self.assertEqual(decision.target_audio_bitrate, "640k")

    def test_dolby_vision_only_flags_warning(self):
        payload = {
            "format": {"format_name": "matroska", "duration": "3600", "size": "15000000000"},
            "streams": [
                {
                    "index": 0,
                    "codec_type": "video",
                    "codec_name": "hevc",
                    "width": 3840,
                    "height": 2160,
                    "side_data_list": [{"side_data_type": "DOVI configuration record"}],
                },
                {"index": 1, "codec_type": "audio", "codec_name": "ac3", "channels": 6},
            ],
        }
        info = parse_ffprobe_output(payload)
        decision = decide_playback(info)
        self.assertTrue(decision.dolby_vision_warning)


class TestAudioProxyCommandsAndTimeParsing(unittest.TestCase):
    def test_time_formatting_and_parsing(self):
        self.assertEqual(format_dlna_time(0), "0:00:00")
        self.assertEqual(format_dlna_time(75), "0:01:15")
        self.assertEqual(format_dlna_time(3661), "1:01:01")
        self.assertAlmostEqual(parse_dlna_time("0:01:15.500"), 75.5)
        self.assertAlmostEqual(parse_time_seek_range("npt=0:02:30-1:30:00"), 150.0)
        self.assertAlmostEqual(parse_time_seek_range("npt=45.25-"), 45.25)
        self.assertIsNone(parse_time_seek_range("invalid"))

    def test_ffmpeg_cmd_strictly_copies_video(self):
        decision = PlaybackDecision(
            mode="audio_remux",
            reason="DTS -> EAC3",
            selected_audio_index=2,
            source_audio_codec="dts",
            target_audio_codec="eac3",
            target_audio_bitrate="640k",
            target_audio_channels=6,
        )
        ts_cmd = build_remux_ffmpeg_args(
            source_path="/media/movie.mkv",
            decision=decision,
            output_format="mpegts",
            start_sec=120.0,
        )
        # Strict spec check: video MUST be copied (-c:v copy), never transcoded
        cv_idx = ts_cmd.index("-c:v")
        self.assertEqual(ts_cmd[cv_idx + 1], "copy")
        ca_idx = ts_cmd.index("-c:a")
        self.assertEqual(ts_cmd[ca_idx + 1], "eac3")
        self.assertIn("-ss", ts_cmd)
        self.assertIn("0:2", ts_cmd)

        hls_cmd = build_remux_ffmpeg_args(
            source_path="/media/movie.mkv",
            decision=decision,
            output_format="hls",
            output_target="/tmp/index.m3u8",
            hls_segment_pattern="/tmp/seg_%05d.ts",
        )
        self.assertEqual(hls_cmd[hls_cmd.index("-c:v") + 1], "copy")
        self.assertIn("hls", hls_cmd)
        self.assertIn("-hls_segment_filename", hls_cmd)


class TestHLSAndSeekIntegration(unittest.TestCase):
    def test_hls_directory_serving_and_caption_header(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            video = tmp_path / "dummy.mkv"
            video.write_bytes(b"MKV")
            srt = tmp_path / "he.srt"
            srt.write_text("1\n00:00:01,000 --> 00:00:02,000\nבדיקה\n", encoding="utf-8")
            hls_dir = tmp_path / "hls"
            hls_dir.mkdir()
            (hls_dir / "index.m3u8").write_text("#EXTM3U\n#EXTINF:4.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n", encoding="utf-8")
            (hls_dir / "seg_00000.ts").write_bytes(b"TSDATA1234567890")

            with MediaServer(video, srt, host="127.0.0.1", port=0, hls_dir=hls_dir) as srv:
                with urllib.request.urlopen(srv.hls_url) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertIn("mpegurl", (resp.headers.get("Content-Type") or "").lower())
                    self.assertEqual(resp.headers.get("CaptionInfo.sec"), srv.subtitle_url)
                    self.assertIn("seg_00000.ts", resp.read().decode("utf-8"))

                seg_url = f"{srv.base_url}/hls/seg_00000.ts"
                with urllib.request.urlopen(seg_url) as resp:
                    self.assertEqual(resp.status, 200)
                    self.assertEqual(resp.read(), b"TSDATA1234567890")

    def test_dlna_seek_soap_action_and_duration_metadata(self):
        meta = build_didl_metadata(
            title="4K DTS Movie",
            video_url="http://10.0.1.238:8765/stream/movie.ts",
            mime_type="video/mp2t",
            dlna_flags="DLNA.ORG_OP=10;DLNA.ORG_CI=1",
            duration="1:45:00",
        )
        self.assertIn('duration="1:45:00"', meta)
        self.assertIn("DLNA.ORG_OP=10;DLNA.ORG_CI=1", meta)

        recorded = []

        class MockSeekTV(BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_POST(self):  # noqa: N802
                body = self.rfile.read(int(self.headers.get("Content-Length", "0"))).decode("utf-8")
                recorded.append((self.headers.get("SOAPAction"), body))
                resp = b'<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><u:SeekResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1"/></s:Body></s:Envelope>'
                self.send_response(200)
                self.send_header("Content-Length", str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

        httpd = HTTPServer(("127.0.0.1", 0), MockSeekTV)
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        try:
            client = DLNAClient(f"http://127.0.0.1:{httpd.server_address[1]}/upnp/control/AVTransport1")
            client.seek("0:01:30")
            self.assertEqual(len(recorded), 1)
            self.assertIn("AVTransport:1#Seek", recorded[0][0])
            self.assertIn("<Unit>REL_TIME</Unit>", recorded[0][1])
            self.assertIn("<Target>0:01:30</Target>", recorded[0][1])
        finally:
            httpd.shutdown()
            httpd.server_close()
            t.join(timeout=2.0)


if __name__ == "__main__":
    unittest.main()
