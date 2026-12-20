"""Run suno-sync without Docker (Windows PC, or the Linux server host for `play`).

Loads settings from .env (like docker compose does) and uses ./data instead of /data.
Usage:  .venv\\Scripts\\python.exe local_run.py <command> [args]   e.g.  serve | sync | phone-page
"""
import os
import sys
import warnings
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"

env_file = ROOT / ".env"
if env_file.is_file():
    for line in env_file.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if line and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            os.environ.setdefault(key.strip(), value.strip())

os.environ.update(
    {
        "DATA_DIR": str(DATA),
        "SUNO_COOKIE_FILE": str(DATA / "suno_cookie.txt"),
        "GDRIVE_CLIENT_SECRET": str(DATA / "google_client_secret.json"),
        "GDRIVE_TOKEN": str(DATA / "google_token.json"),
    }
)
os.chdir(ROOT)
sys.path.insert(0, str(ROOT))
warnings.filterwarnings("ignore", category=FutureWarning)  # google libs nag about old Python versions
for stream in (sys.stdout, sys.stderr):
    try:
        stream.reconfigure(encoding="utf-8")  # Hebrew titles in the Windows console
    except Exception:
        pass

from app.__main__ import main  # noqa: E402

sys.exit(main(sys.argv[1:]))
