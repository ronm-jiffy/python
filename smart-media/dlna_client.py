"""DLNA / UPnP (AVTransport) client and SSDP discovery for Samsung Tizen TVs."""

from __future__ import annotations

import socket
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import List, Optional
from urllib.parse import urljoin
from xml.sax.saxutils import escape


AV_TRANSPORT_SERVICE = "urn:schemas-upnp-org:service:AVTransport:1"
SSDP_ADDR = "239.255.255.250"
SSDP_PORT = 1900


@dataclass
class DiscoveredDevice:
    location: str
    st: str
    server: str = ""
    usn: str = ""


def discover_ssdp(
    search_target: str = AV_TRANSPORT_SERVICE,
    timeout: float = 3.0,
) -> List[DiscoveredDevice]:
    """Send an SSDP M-SEARCH multicast probe and return discovered devices."""
    message = "\r\n".join(
        [
            "M-SEARCH * HTTP/1.1",
            f"HOST: {SSDP_ADDR}:{SSDP_PORT}",
            'MAN: "ssdp:discover"',
            "MX: 2",
            f"ST: {search_target}",
            "",
            "",
        ]
    ).encode("utf-8")

    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    sock.settimeout(timeout)
    devices: List[DiscoveredDevice] = []
    seen_locations = set()
    try:
        sock.sendto(message, (SSDP_ADDR, SSDP_PORT))
        while True:
            try:
                data, _ = sock.recvfrom(4096)
            except socket.timeout:
                break
            text = data.decode("utf-8", errors="replace")
            headers = {}
            for line in text.splitlines()[1:]:
                if ":" in line:
                    k, v = line.split(":", 1)
                    headers[k.strip().lower()] = v.strip()
            location = headers.get("location", "")
            if location and location not in seen_locations:
                seen_locations.add(location)
                devices.append(
                    DiscoveredDevice(
                        location=location,
                        st=headers.get("st", ""),
                        server=headers.get("server", ""),
                        usn=headers.get("usn", ""),
                    )
                )
    finally:
        sock.close()

    return devices


def find_av_transport_control_url(description_xml: str, base_url: str) -> Optional[str]:
    """Extract the AVTransport controlURL from a UPnP device description XML."""
    root = ET.fromstring(description_xml)
    for service in root.iter():
        if service.tag.endswith("service"):
            service_type = None
            control_url = None
            for child in service:
                if child.tag.endswith("serviceType"):
                    service_type = (child.text or "").strip()
                elif child.tag.endswith("controlURL"):
                    control_url = (child.text or "").strip()
            if service_type == AV_TRANSPORT_SERVICE and control_url:
                return urljoin(base_url, control_url)
    return None


def build_didl_metadata(
    title: str,
    video_url: str,
    subtitle_url: Optional[str] = None,
    subtitle_type: str = "srt",
    mime_type: str = "video/x-matroska",
    dlna_flags: str = "*",
    duration: Optional[str] = None,
) -> str:
    """Build DIDL-Lite XML metadata including Samsung CaptionInfoEx for subtitles."""
    escaped_title = escape(title)
    escaped_video = escape(video_url)
    escaped_mime = escape(mime_type)
    escaped_flags = escape(dlna_flags)
    duration_attr = f' duration="{escape(duration)}"' if duration else ""

    subtitle_xml = ""
    if subtitle_url:
        escaped_sub = escape(subtitle_url)
        escaped_sub_type = escape(subtitle_type)
        subtitle_xml = (
            f'<sec:CaptionInfoEx sec:type="{escaped_sub_type}">{escaped_sub}</sec:CaptionInfoEx>'
            f'<sec:CaptionInfo sec:type="{escaped_sub_type}">{escaped_sub}</sec:CaptionInfo>'
        )

    return (
        '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" '
        'xmlns:dc="http://purl.org/dc/elements/1.1/" '
        'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" '
        'xmlns:sec="http://www.sec.co.kr/dlna">'
        '<item id="0" parentID="-1" restricted="1">'
        f"<dc:title>{escaped_title}</dc:title>"
        "<upnp:class>object.item.videoItem</upnp:class>"
        f'<res{duration_attr} protocolInfo="http-get:*:{escaped_mime}:{escaped_flags}">{escaped_video}</res>'
        f"{subtitle_xml}"
        "</item>"
        "</DIDL-Lite>"
    )


def build_soap_envelope(action: str, body_inner: str, service_type: str = AV_TRANSPORT_SERVICE) -> str:
    """Wrap an AVTransport action inside a SOAP 1.1 envelope."""
    return (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
        's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">'
        "<s:Body>"
        f'<u:{action} xmlns:u="{service_type}">'
        f"{body_inner}"
        f"</u:{action}>"
        "</s:Body>"
        "</s:Envelope>"
    )


class DLNAClient:
    """Minimal UPnP AVTransport client for controlling playback on a TV."""

    def __init__(self, control_url: str, timeout: float = 10.0) -> None:
        self.control_url = control_url
        self.timeout = timeout

    def _call(self, action: str, body_inner: str) -> str:
        payload = build_soap_envelope(action, body_inner).encode("utf-8")
        req = urllib.request.Request(
            self.control_url,
            data=payload,
            method="POST",
            headers={
                "Content-Type": 'text/xml; charset="utf-8"',
                "SOAPAction": f'"{AV_TRANSPORT_SERVICE}#{action}"',
                "User-Agent": "smart-media/1.0 UPnP/1.0 DLNADOC/1.50",
            },
        )
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            return resp.read().decode("utf-8", errors="replace")

    def set_av_transport_uri(
        self,
        uri: str,
        title: str = "smart-media",
        subtitle_url: Optional[str] = None,
        mime_type: str = "video/x-matroska",
        dlna_flags: str = "*",
        duration: Optional[str] = None,
        instance_id: int = 0,
    ) -> str:
        metadata = build_didl_metadata(
            title=title,
            video_url=uri,
            subtitle_url=subtitle_url,
            mime_type=mime_type,
            dlna_flags=dlna_flags,
            duration=duration,
        )
        inner = (
            f"<InstanceID>{instance_id}</InstanceID>"
            f"<CurrentURI>{escape(uri)}</CurrentURI>"
            f"<CurrentURIMetaData>{escape(metadata)}</CurrentURIMetaData>"
        )
        old_timeout = self.timeout
        self.timeout = max(old_timeout, 25.0)
        try:
            return self._call("SetAVTransportURI", inner)
        finally:
            self.timeout = old_timeout

    def play(self, speed: str = "1", instance_id: int = 0) -> str:
        inner = f"<InstanceID>{instance_id}</InstanceID><Speed>{escape(speed)}</Speed>"
        old_timeout = self.timeout
        self.timeout = max(old_timeout, 25.0)
        try:
            return self._call("Play", inner)
        finally:
            self.timeout = old_timeout

    def seek(self, target: str, unit: str = "REL_TIME", instance_id: int = 0) -> str:
        """Seek playback to a target time (e.g. '0:00:15') using REL_TIME."""
        inner = (
            f"<InstanceID>{instance_id}</InstanceID>"
            f"<Unit>{escape(unit)}</Unit>"
            f"<Target>{escape(target)}</Target>"
        )
        old_timeout = self.timeout
        self.timeout = max(old_timeout, 25.0)
        try:
            return self._call("Seek", inner)
        finally:
            self.timeout = old_timeout

    def pause(self, instance_id: int = 0) -> str:
        inner = f"<InstanceID>{instance_id}</InstanceID>"
        return self._call("Pause", inner)

    def stop(self, instance_id: int = 0) -> str:
        inner = f"<InstanceID>{instance_id}</InstanceID>"
        return self._call("Stop", inner)

    def get_transport_info(self, instance_id: int = 0) -> dict:
        inner = f"<InstanceID>{instance_id}</InstanceID>"
        xml_text = self._call("GetTransportInfo", inner)
        root = ET.fromstring(xml_text)
        result = {}
        for elem in root.iter():
            tag = elem.tag.split("}")[-1]
            if tag in ("CurrentTransportState", "CurrentTransportStatus", "CurrentSpeed"):
                result[tag] = (elem.text or "").strip()
        return result

    def get_position_info(self, instance_id: int = 0) -> dict:
        inner = f"<InstanceID>{instance_id}</InstanceID>"
        xml_text = self._call("GetPositionInfo", inner)
        root = ET.fromstring(xml_text)
        result = {}
        for elem in root.iter():
            tag = elem.tag.split("}")[-1]
            if tag in ("TrackDuration", "RelTime", "TrackURI"):
                result[tag] = (elem.text or "").strip()
        return result


def fetch_control_url(location_url: str, timeout: float = 5.0) -> Optional[str]:
    """Fetch a UPnP description XML from location_url and return AVTransport controlURL."""
    with urllib.request.urlopen(location_url, timeout=timeout) as resp:
        xml_text = resp.read().decode("utf-8", errors="replace")
    return find_av_transport_control_url(xml_text, location_url)
