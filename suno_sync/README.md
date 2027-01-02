# suno-sync

Copies my Suno songs (downloading unlocked songs and recording locked songs via Chromium/PulseAudio) to Google Drive and gives each one a share page with live lyrics.
Full setup guide: [SETUP.md](SETUP.md).

## Links

| What | Link | Login |
|---|---|---|
| **My songs** (phone page: all songs + Share/Copy buttons) | https://ronm-jiffy.github.io/python/songs.html | password = `PHONE_PAGE_PASSWORD` in `.env` (empty = `ADMIN_PASSWORD`) |
| **Admin page** (share links with label/expiry, play counts) | http://localhost:8080/admin (on the home server: `http://<server>:8080/admin`) | user `admin`, password = `ADMIN_PASSWORD` in `.env` |

## Restart the server

- **This PC:** double-click **`restart_server.bat`**. Also use it after editing `.env` (e.g. a new password).
- **Home server (Docker):** `docker compose up -d` (after editing `.env`; `docker compose restart` does not reload it).

## Get new songs + update the phone page

Double-click **`sync_songs.bat`**: it downloads newly unlocked songs, uploads them to Drive, and updates the phone page (GitHub publishes it in about a minute).
Only the phone page: **`update_phone_page.bat`**.

On Linux, `./sync_songs.sh` syncs all new songs; `./sync_songs.sh "Song title"`
tests the full process for one matching song, even if already synced. Both run
in Docker. Unlocked songs are downloaded; locked songs are played in Chromium,
recorded from the host sound-card monitor, and converted using Suno's duration.
Both modes also update and publish the phone page.

After updating the code, run `docker compose build suno-sync` to rebuild the image.
The Linux Compose override mounts `/run/user/${PUID:-1001}/pulse/native` for
PulseAudio/PipeWire access. Set `PUID` and `PGID` in `.env` to the host audio user's
UID/GID (`id -u` / `id -g`). That user's audio session must be running.
Recordings are saved in the shared `data/wav/` directory.

## Songs on the phone (Spotify)

Drive (My Drive):
```
audio/
  suno_sync_extras/      covers, lyrics .txt, info .json (used by the song pages)
  synced/                ← sync this folder to the phone
    suno_songs/          MP3s (title, date, cover inside) + .lrc timed lyrics
    audiobooks/          (moved here by hand)
```
On Android, sync `audio/synced` to `Music` with **Autosync for Google Drive** (download only), then in Spotify: Settings → Local files → *Show audio files from this device*.
Folder names are set in `.env` (`GDRIVE_FOLDER_NAME`, `GDRIVE_EXTRAS_FOLDER`); after changing them run `.venv\Scripts\python.exe local_run.py drive-layout`.

## Play songs (stream only)

Plays songs from the Suno library on the machine's speakers, like suno.com does; nothing is saved.
- **Home server (Linux):** `sudo apt install mpv python3-venv` once, then `./play_song.sh` (newest), `./play_song.sh skibidi`, `./play_song.sh --random`, `./play_song.sh --list`. Run it on the host, not in Docker (the container has no sound).
- **This PC:** `play_song.bat` with the same options (uses VLC).

Keys: `q` = next song, `Ctrl+C` = stop.

## Add songs

On Linux, run `./sync_songs.sh` — unlocked songs are downloaded directly and locked songs are automatically recorded via Chromium/PulseAudio. On Windows, unlock a song on suno.com (Download → Unlock & Download), then run `sync_songs.bat` (the home server also syncs it within an hour). Songs downloaded earlier: put the MP3s (file name = song title) in `data\import` and run `.venv\Scripts\python.exe local_run.py import`.
