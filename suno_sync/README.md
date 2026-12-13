# suno-sync

Copies my unlocked Suno songs to Google Drive (folder **Suno Songs**) and gives each one a share page with live lyrics.
Full setup guide: [SETUP.md](SETUP.md).

## Links

| What | Link | Login |
|---|---|---|
| **My songs** (phone page: all songs + Share/Copy buttons) | https://ronm-jiffy.github.io/python/songs.html | password = `PHONE_PAGE_PASSWORD` in `.env` (empty = `ADMIN_PASSWORD`) |
| **Admin page** (share links with label/expiry, play counts) | http://localhost:8080/admin (on the home server: `http://<server>:8080/admin`) | user `admin`, password = `ADMIN_PASSWORD` in `.env` |

## Restart the server

- **This PC:** double-click **`restart_server.bat`**. Also use it after editing `.env` (e.g. a new password).
- **Home server (Docker):** `docker compose up -d` (after editing `.env`; `docker compose restart` does not reload it).

## Update the phone page

Double-click **`update_phone_page.bat`** after new songs sync. It rebuilds the page and pushes it; GitHub publishes it in about a minute.

## Add songs

Unlock a song on suno.com (Download → Unlock & Download); the home server syncs it within an hour (on this PC run `.venv\Scripts\python.exe local_run.py sync`). Songs downloaded earlier: put the MP3s (file name = song title) in `data\import` and run `.venv\Scripts\python.exe local_run.py import`.
