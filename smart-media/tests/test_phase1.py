"""Unit and integration tests for smart-media Phase 1 POC."""

from __future__ import annotations

import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

PROJECT_DIR = Path(__file__).resolve().parent.parent
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

from dlna_client import (
    DLNAClient,
    build_didl_metadata,
    find_av_transport_control_url,
)
from media_server import MediaServer, parse_byte_range
from tv_control import parse_tv_info, send_remote_key, wake_on_lan


SAMPLE_DEVICE_XML = """<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
  <device>
    <friendlyName>Samsung QE65Q80T</friendlyName>
    <serviceList>
      <service>
        <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>
        <controlURL>/upnp/control/AVTransport1</controlURL>
      </service>
    </serviceList>
  </device>
</root>
"""


class TestByteRangeParsing(unittest.TestCase):
    def test_closed_range(self):
        self.assertEqual(parse_byte_range("bytes=0-9", 100), (0, 9))
        self.assertEqual(parse_byte_range("bytes=50-200", 100), (50, 99))

    def test_open_ended_range(self):
        self.assertEqual(parse_byte_range("bytes=10-", 100), (10, 99))

    def test_suffix_range(self):
        self.assertEqual(parse_byte_range("bytes=-10", 100), (90, 99))

    def test_invalid_or_unsatisfiable(self):
        self.assertIsNone(parse_byte_range("bytes=100-150", 100))
        self.assertIsNone(parse_byte_range("bytes=20-10", 100))
        self.assertIsNone(parse_byte_range("items=0-5", 100))
        self.assertIsNone(parse_byte_range("bytes=-", 100))


class TestMediaServer(unittest.TestCase):
    def setUp(self):
        self.tmpdir = tempfile.TemporaryDirectory()
        self.video = Path(self.tmpdir.name) / "sample_4k_hdr10.mkv"
        self.video.write_bytes(b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ")
        self.srt = Path(self.tmpdir.name) / "sample_he.srt"
        self.srt.write_text(
            "1\n00:00:01,000 --> 00:00:03,000\nשלום עולם\n",
            encoding="utf-8",
        )
        self.server = MediaServer(
            video_path=self.video,
            subtitle_path=self.srt,
            host="127.0.0.1",
            port=0,
        )
        self.server.start()

    def tearDown(self):
        self.server.stop()
        self.tmpdir.cleanup()

    def test_full_video_and_caption_header(self):
        with urllib.request.urlopen(self.server.video_url) as resp:
            self.assertEqual(resp.status, 200)
            self.assertEqual(resp.headers.get("Accept-Ranges"), "bytes")
            self.assertEqual(resp.headers.get("CaptionInfo.sec"), self.server.subtitle_url)
            self.assertEqual(resp.read(), self.video.read_bytes())

    def test_video_byte_range_206(self):
        req = urllib.request.Request(
            self.server.video_url,
            headers={"Range": "bytes=10-15"},
        )
        with urllib.request.urlopen(req) as resp:
            self.assertEqual(resp.status, 206)
            self.assertEqual(resp.headers.get("Content-Range"), "bytes 10-15/36")
            self.assertEqual(resp.read(), b"ABCDEF")

    def test_video_range_416(self):
        req = urllib.request.Request(
            self.server.video_url,
            headers={"Range": "bytes=100-110"},
        )
        with self.assertRaises(urllib.error.HTTPError) as ctx:
            urllib.request.urlopen(req)
        self.assertEqual(ctx.exception.code, HTTPStatus.REQUESTED_RANGE_NOT_SATISFIABLE)

    def test_hebrew_subtitle_utf8(self):
        with urllib.request.urlopen(self.server.subtitle_url) as resp:
            self.assertEqual(resp.status, 200)
            self.assertIn("utf-8", (resp.headers.get("Content-Type") or "").lower())
            text = resp.read().decode("utf-8")
            self.assertIn("שלום עולם", text)


class TestDLNAAndTVControl(unittest.TestCase):
    def test_find_av_transport_control_url(self):
        url = find_av_transport_control_url(
            SAMPLE_DEVICE_XML,
            "http://192.168.1.50:9197/dmr",
        )
        self.assertEqual(url, "http://192.168.1.50:9197/upnp/control/AVTransport1")

    def test_didl_metadata_contains_caption_info_ex(self):
        meta = build_didl_metadata(
            title="Movie & Test",
            video_url="http://192.168.1.10:8765/video/test.mkv",
            subtitle_url="http://192.168.1.10:8765/subtitle/he.srt",
        )
        self.assertIn("Movie &amp; Test", meta)
        self.assertIn('sec:CaptionInfoEx sec:type="srt"', meta)
        self.assertIn("http://192.168.1.10:8765/subtitle/he.srt", meta)

    def test_dlna_client_set_uri_and_play_against_mock_tv(self):
        recorded = []

        class MockTVHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):  # noqa: A002
                pass

            def do_POST(self):  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length).decode("utf-8")
                recorded.append((self.headers.get("SOAPAction"), body))
                self.send_response(200)
                self.send_header("Content-Type", 'text/xml; charset="utf-8"')
                response = (
                    '<?xml version="1.0"?>'
                    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/">'
                    "<s:Body>"
                    '<u:GetTransportInfoResponse xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">'
                    "<CurrentTransportState>PLAYING</CurrentTransportState>"
                    "<CurrentTransportStatus>OK</CurrentTransportStatus>"
                    "<CurrentSpeed>1</CurrentSpeed>"
                    "</u:GetTransportInfoResponse>"
                    "</s:Body></s:Envelope>"
                ).encode("utf-8")
                self.send_header("Content-Length", str(len(response)))
                self.end_headers()
                self.wfile.write(response)

        httpd = HTTPServer(("127.0.0.1", 0), MockTVHandler)
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()
        try:
            control_url = f"http://127.0.0.1:{httpd.server_address[1]}/upnp/control/AVTransport1"
            client = DLNAClient(control_url)
            client.set_av_transport_uri(
                uri="http://192.168.1.10:8765/video/sample.mkv",
                title="Sample",
                subtitle_url="http://192.168.1.10:8765/subtitle/he.srt",
            )
            client.play()
            info = client.get_transport_info()
            self.assertEqual(info["CurrentTransportState"], "PLAYING")
            self.assertEqual(len(recorded), 3)
            self.assertIn("SetAVTransportURI", recorded[0][0])
            self.assertIn("CaptionInfoEx", recorded[0][1])
            self.assertIn("Play", recorded[1][0])
        finally:
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=2.0)

    def test_parse_tv_info(self):
        info = parse_tv_info(
            {
                "device": {
                    "name": "Living Room TV",
                    "modelName": "QE65Q80TATXXU",
                    "OS": "Tizen",
                    "wifiMac": "AA:BB:CC:DD:EE:FF",
                }
            }
        )
        self.assertEqual(info.model_name, "QE65Q80TATXXU")
        self.assertEqual(info.os_name, "Tizen")
        self.assertEqual(info.wifi_mac, "AA:BB:CC:DD:EE:FF")

    def test_send_remote_key_graceful_without_dependency(self):
        # If samsungtvws is not installed, should return False rather than crashing.
        from unittest.mock import patch

        with patch.dict(sys.modules, {"samsungtvws": None}):
            result = send_remote_key("127.0.0.1", "KEY_HOME")
        self.assertFalse(result)

    def test_wake_on_lan_invalid_mac_raises(self):
        with self.assertRaises(ValueError):
            wake_on_lan("NOT-A-MAC")


if __name__ == "__main__":
    unittest.main()
