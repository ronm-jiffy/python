"""Centralized rotating file logger for smart-media debugging.

Writes structured timestamped logs to `logs/smart_media.log` (5 MB x 5 backups)
so every playback session, P2P race, FFmpeg remux, TV HTTP request, and DLNA
state transition can be inspected after the fact.
"""

from __future__ import annotations

import logging
import os
from logging.handlers import RotatingFileHandler
from pathlib import Path
from typing import List


DEFAULT_LOG_DIR = Path(__file__).resolve().parent / "logs"
DEFAULT_LOG_FILE = DEFAULT_LOG_DIR / "smart_media.log"

_CONFIGURED = False


def get_log_file_path() -> Path:
    custom = os.getenv("SMART_MEDIA_LOG_FILE", "").strip()
    return Path(custom) if custom else DEFAULT_LOG_FILE


def setup_logging(log_file: Path | None = None) -> logging.Logger:
    """Configure the root `smart_media` rotating file logger once."""
    global _CONFIGURED
    root_logger = logging.getLogger("smart_media")
    if _CONFIGURED and log_file is None:
        return root_logger

    target = log_file or get_log_file_path()
    target.parent.mkdir(parents=True, exist_ok=True)

    root_logger.setLevel(logging.INFO)
    root_logger.propagate = False

    # Avoid duplicate handlers if called again with a custom path in tests
    for h in list(root_logger.handlers):
        root_logger.removeHandler(h)
        try:
            h.close()
        except Exception:
            pass

    fmt = logging.Formatter(
        "%(asctime)s [%(levelname)s] [%(name)s] %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )

    fh = RotatingFileHandler(
        str(target),
        maxBytes=5 * 1024 * 1024,
        backupCount=5,
        encoding="utf-8",
    )
    fh.setFormatter(fmt)
    root_logger.addHandler(fh)

    _CONFIGURED = True
    return root_logger


def get_logger(component: str) -> logging.Logger:
    setup_logging()
    return logging.getLogger(f"smart_media.{component}")


def read_recent_logs(lines: int = 150, log_file: Path | None = None) -> List[str]:
    """Return the last `lines` lines from the rotating log file."""
    target = log_file or get_log_file_path()
    if not target.is_file():
        return []
    try:
        content = target.read_text(encoding="utf-8", errors="replace").splitlines()
        return content[-max(1, min(lines, 1000)) :]
    except Exception:
        return []
