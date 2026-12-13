# suno-sync

Downloads your **new, finished** Suno songs (from *Library → Creations*) and puts them in a Google Drive folder.

For each song it writes:

| File | Contents |
|---|---|
| `2026-12-13 - Song Title (abcd1234).mp3` | MP3 with embedded **cover image**, **lyrics** (USLT), **artist**, **title**, **album**, **creation date**, style tags as genre/comment, Suno ID + link |
| `… .jpg` | cover art (optional, `UPLOAD_IMAGE_FILE`) |
| `… .txt` | lyrics plus title/artist/date/style/prompt header (optional, `UPLOAD_LYRICS_FILE`) |

"Non-preview" means the song has finished generating: `status == complete` with a real CDN MP3. Songs still generating (the streaming preview) are skipped and picked up on the next run. Songs in Trash are skipped unless `INCLUDE_TRASHED=true`.

Already-synced songs are recorded in `data/state.sqlite3`, so each song is downloaded only once.

> ⚠️ Suno has no official API. This tool calls the same private endpoints the suno.com website uses, so it can break when Suno changes them. Use it only with your own account and in a gentle way (it polls once an hour by default). Check Suno's Terms of Service for your plan.

---

## 1. Get your Suno "credential" (cookie)

Suno has no username/password login a script can use (it signs in with Google/Discord/Apple/phone and uses a captcha). The tool reuses your browser session instead:

1. In Chrome/Edge, sign in at **https://suno.com**.
2. Press **F12** → **Network** tab → reload the page.
3. In the filter box type `__clerk_api_version` (or `client?`). Click a request going to **auth.suno.com** (older accounts: `clerk.suno.com`).
4. Under **Request Headers**, copy the whole value of **Cookie**. It must contain `__client=...`.
5. Paste it as a single line into `data/suno_cookie.txt`.

The `__client` cookie lasts a long time (usually months). When it expires, the logs show `SunoAuthError`. Paste a fresh cookie into the file; you don't need to restart the container.

Treat this cookie like a password: anyone who has it can use your Suno account.

## 2. Google Drive access (one time)

A personal Google account needs an OAuth "Desktop app" client:

1. Go to https://console.cloud.google.com/, create a project (e.g. `suno-sync`).
2. **APIs & Services → Library →** enable **Google Drive API**.
3. **APIs & Services → OAuth consent screen**: User type *External*, fill the app name and your email, and add yourself under **Test users**.
   *Tip:* After setup, click **Publish app** ("In production"; no verification is needed for personal use). In "Testing" mode, Google expires refresh tokens after 7 days.
4. **Credentials → Create credentials → OAuth client ID → Desktop app**. Download the JSON and save it as `data/google_client_secret.json`.
5. Authorise (creates `data/google_token.json`):

   **On the same machine as your browser:**
   ```powershell
   docker compose run --rm -p 8765:8765 suno-sync auth-drive
   ```
   Open the printed URL and approve.

   **On a headless/remote server:**
   ```powershell
   docker compose run --rm suno-sync auth-drive --manual
   ```
   Open the URL on any PC and approve. The browser then lands on a `localhost:8765` page that fails to load. Copy that full address and paste it back into the terminal.

   You can also run the auth on your PC and copy `data/google_token.json` to the server.

By default the app creates a folder **"Suno Songs"** in your My Drive (`GDRIVE_FOLDER_NAME`) and only has access to files it created (`drive.file` scope). To use an existing folder, set `GDRIVE_FOLDER_ID` (the id from the folder URL). That needs the full Drive scope, so run `auth-drive` again after changing it.

## 3. Configure & run

```powershell
copy .env.example .env      # Linux: cp .env.example .env
```
Edit `.env` (at least `ARTIST_NAME`, and probably `TZ`). Then:

```powershell
docker compose build
```
```powershell
docker compose run --rm suno-sync check
```
`check` verifies the Suno login and lists your newest songs, each marked FINAL or PREVIEW.

Choose what "new" means on the first run:
- **Everything in your library:** leave `SYNC_SINCE` empty.
- **From a date onward:** `SYNC_SINCE=2026-12-01`.
- **Only songs you make from now on:**
  ```powershell
  docker compose run --rm suno-sync baseline
  ```

Then start the service (syncs every `INTERVAL_MINUTES`, restarts with the machine):
```powershell
docker compose up -d
```
```powershell
docker compose logs -f
```

Run a single pass by hand:
```powershell
docker compose run --rm suno-sync sync
```

### Commands

| Command | What it does |
|---|---|
| `run` (default) | loop forever, one sync every `INTERVAL_MINUTES` |
| `sync` | one pass, then exit (exit code 1 if any song failed) |
| `check` | test Suno login, list newest 20 clips |
| `dump-feed` | save raw API response to `data/feed_page0.json`, useful if Suno changes its API |
| `baseline` | mark all current songs as synced without downloading |
| `auth-drive [--manual]` | Google Drive authorisation |

## Deployment notes

- **Windows Server / Windows PC:** Docker Desktop with WSL2 (Linux containers). Keep the project folder **outside OneDrive** on the server, so OneDrive doesn't lock the sqlite/state files.
- **Linux server:** `docker compose up -d` works the same. The container runs as UID 1000. If `./data` belongs to a different user, run `sudo chown -R 1000:1000 data`.
- Without Google Drive: set `GDRIVE_ENABLED=false`. Files stay in `data/songs/`, which you can point at a Google Drive for Desktop / rclone-synced folder.
- Everything persistent lives in `./data`: cookie, Google token, state, and local song copies. Back up this folder, and don't share it.

## Troubleshooting

| Symptom | Fix |
|---|---|
| `SunoAuthError: no active session` / 401 | The cookie expired or is missing `__client`. Copy a fresh cookie (step 1). |
| `check` works but returns 0 clips / odd shape | Run `dump-feed`, look at the JSON, and adjust `SUNO_FEED_PATH` (e.g. `/api/feed/?page={page}`). |
| `invalid_grant` from Google | The token expired (the app is still in "Testing" mode) or was revoked. Publish the app and run `auth-drive` again. |
| `insufficientPermissions` with `GDRIVE_FOLDER_ID` | Run `auth-drive` again after setting the folder ID (it needs the broader scope). |
