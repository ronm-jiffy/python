# suno-sync

Downloads your **new, finished** Suno songs (from *Library → Creations*) and puts them in a Google Drive folder.

For each song it writes:

| File | Contents |
|---|---|
| `2026-12-13 - Song Title (abcd1234).mp3` | MP3 with embedded **cover image**, **lyrics** (USLT), **artist**, **title**, **album**, **creation date**, style tags as genre/comment, Suno ID + link |
| `… .jpg` | cover art (optional, `UPLOAD_IMAGE_FILE`) |
| `… .txt` | lyrics plus title/artist/date/style/prompt header (optional, `UPLOAD_LYRICS_FILE`) |
| `… .lrc` | timed lyrics (when Suno has them), for players that show synced lyrics |
| `… .json` | song info for the share players: title, artist, date, style, lyrics, word timings, Drive ids |

"Non-preview" means the song has finished generating: `status == complete` with a real CDN MP3. Songs still generating (the streaming preview) are skipped and picked up on the next run. Songs in Trash are skipped unless `INCLUDE_TRASHED=true`.

Already-synced songs are recorded in `data/state.sqlite3`, so each song is downloaded only once.

**Download limit:** Suno now limits downloads per account (Free plan: a few lifetime downloads that never reset; Pro/Premier: a monthly allowance). Unlocked songs are downloaded directly using the same download request as the website, so the app never spends a download. On Linux (via `./sync_songs.sh`), locked songs are automatically played in Chromium, recorded from the host PulseAudio/PipeWire sound-card monitor, and converted to MP3 using Suno's exact track duration. In API-only mode, locked songs are skipped until unlocked or recorded.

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

A personal Google account needs an OAuth "Desktop app" client.

**Already done** in the Google Cloud project **suno-sync** (`suno-sync-517609`): the Google Drive API is enabled, the sign-in screen is set up (External, In production), and there's a Desktop client named **suno-sync home server**. Its secret was deliberately *not* downloaded on the work PC. On the home PC:

1. Open https://console.cloud.google.com/auth/clients?project=suno-sync-517609 and click **suno-sync home server**.
2. Click **Add secret**, then download the JSON for the new secret. Save it as `data/google_client_secret.json`. You can then disable/delete the old, never-downloaded secret on the same page.
3. Authorise (creates `data/google_token.json`):

   **On the same machine as your browser:**
   ```powershell
   docker compose run --rm -p 8766:8766 suno-sync auth-drive
   ```
   Open the printed URL and approve.

   **On a headless/remote server:**
   ```powershell
   docker compose run --rm suno-sync auth-drive --manual
   ```
   Open the URL on any PC and approve. The browser then lands on a `localhost:8766` page that fails to load. Copy that full address and paste it back into the terminal.

   You can also run the auth on your PC and copy `data/google_token.json` to the server.

By default the app creates **`audio/synced/suno_songs`** (MP3s + `.lrc`, `GDRIVE_FOLDER_NAME`) and **`audio/suno_sync_extras`** (covers, lyrics, info, `GDRIVE_EXTRAS_FOLDER`) in your My Drive, and only has access to files it created (`drive.file` scope). To use an existing folder, set `GDRIVE_FOLDER_ID` (the id from the folder URL). That needs the full Drive scope, so run `auth-drive` again after changing it.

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
| `check` | test Suno login, list newest 20 clips (FINAL/PREVIEW, unlocked/LOCKED) |
| `dump-feed` | save raw API response to `data/feed_page0.json`, useful if Suno changes its API |
| `baseline` | mark all current songs as synced without downloading |
| `auth-drive [--manual]` | Google Drive authorisation |
| `serve` | web player + admin page for share links (the `player` compose service runs this) |
| `backfill` | upgrade songs downloaded earlier: info json, live lyrics, Drive sharing/links |
| `import [--dry-run] [folder]` | import mp3s you downloaded from Suno yourself (default `data/import`). Files are matched to your songs by file name = title (and length when several versions share a title), then tagged, given lyrics/live lyrics from Suno, uploaded and shared like synced songs. Use `--dry-run` first to see the matches. |

## 4. Sharing songs with friends

Friends can't play Suno songs without a Suno login, so this project has its own player page. It looks like a Suno song page:
- the cover art, with a blurred background made from it
- title, artist, creation date, length and style tags
- a play/seek bar
- **live lyrics**: the current line is highlighted (word by word when Suno has word timings), the lyrics scroll along with the song, and tapping a line jumps to it
- a Share button, and optionally a Download button

Hebrew/RTL lyrics display correctly, and lock-screen controls show the cover.

Live lyrics come from Suno's word timings, which are saved during sync. If a song has no timings, the page spreads the lines over the song's length and labels the timing "approximate".

There are two ways to host the page. You can use either or both.

| | **A. Web player on your server** (`player` service) | **B. Static page + Google Drive** (GitHub Pages) |
|---|---|---|
| Song files come from | your server (`data/songs`) | your Google Drive (files shared "anyone with link") |
| Works when the server is off | no | **yes** |
| Link preview in WhatsApp/Telegram | **song cover + title** | generic text |
| Create / revoke links, see play counts | **yes** (admin page) | no; stop sharing the Drive file to revoke |
| Link looks like | `https://songs.example.com/s/Xk2…` | `https://ronm-jiffy.github.io/python/#1AbC…` |

### A. Web player on your server

1. In `.env`, set `ADMIN_PASSWORD` (and `ADMIN_USER` if you want a different user name). Keep `KEEP_LOCAL=true`, because this player serves the local copies.
2. Start it:
   ```powershell
   docker compose up -d
   ```
3. Open `http://<server>:8080/admin` and sign in. Each song has a **New link** button. You can add a label for who the link is for, an expiry date, and allow downloads. The new link is copied to your clipboard. The admin page also shows play counts and lets you **Revoke** a link.

   Only the page for that one song is public. The rest of your library and the admin page stay private.

**Making it reachable from the internet** (friends outside your home network): use a free **Cloudflare Tunnel**. It gives you HTTPS and needs no router port forwarding:

1. In the Cloudflare dashboard, go to **Zero Trust → Networks → Tunnels → Create tunnel** (type *Cloudflared*). Copy the tunnel token.
2. Add a **Public hostname**, e.g. `songs.yourdomain.com`, with service `http://player:8080`.
3. In `.env`, set `CLOUDFLARE_TUNNEL_TOKEN=<token>` and `PUBLIC_BASE_URL=https://songs.yourdomain.com`.
4. Start the tunnel:
   ```powershell
   docker compose --profile tunnel up -d
   ```

You need a domain on Cloudflare for this. Alternatives are Tailscale Funnel or a port forward with a reverse proxy.

**Protecting the admin page:** in Cloudflare Zero Trust → Access, you can add an Access policy for `songs.yourdomain.com/admin*`, so only your email can open it. Keep the share links (`/s/*`) public.

### B. Static page + Google Drive (GitHub Pages)

1. **Make Drive files streamable.** In `.env`, set `GDRIVE_LINK_SHARING=true`. Each new song's mp3, cover and info `.json` then get *anyone with the link can view*. Drive file ids are random, so only people you send a link to can find a song.
2. **Create a Google API key.** In the same Google Cloud project, go to **APIs & Services → Credentials → Create credentials → API key**. Then edit the key:
   - *Application restrictions:* **Websites**, add `https://ronm-jiffy.github.io/*`.
   - *API restrictions:* **Google Drive API** only.

   This key is visible inside the public page. That's normal for browser keys, and the two restrictions are what keep it safe.
3. **Turn on GitHub Pages** for the repo:
   - **Settings → Pages → Source: GitHub Actions**.
   - **Settings → Secrets and variables → Actions → Variables:** add `SUNO_PLAYER_GDRIVE_API_KEY` = your key. Optionally add `SUNO_PLAYER_ALLOW_DOWNLOAD` = `true`.
   - Run the **suno-player-pages** workflow (Actions tab → *Run workflow*). After that it redeploys automatically whenever `suno_sync/web` changes.
4. In `.env`, set `STATIC_PLAYER_URL=https://ronm-jiffy.github.io/python/`.

From then on, each synced song gets a link `STATIC_PLAYER_URL#<info-file-id>`. You'll find it in the sync log, in the song's local `.json` (`static_link`), and on the admin page (**Drive** row).

To turn on sharing for songs downloaded before you enabled it, run:
```powershell
docker compose run --rm suno-sync backfill
```
`backfill` also fetches live lyrics and writes the `.json`/`.lrc` files for those older songs.

Note that the Drive folder itself doesn't need to be shared. Each song's files are shared individually, so a friend with one link can't browse your other songs. If you also share the whole Drive folder with someone, they can see everything in it.

## Deployment notes

- **Windows Server / Windows PC:** Docker Desktop with WSL2 (Linux containers). Keep the project folder **outside OneDrive** on the server, so OneDrive doesn't lock the sqlite/state files.
- **Linux server:** `docker compose up -d` works the same. Set `PUID` and `PGID` in `.env` to match the host user's UID/GID (`id -u` / `id -g`, e.g. `1001`) so the container can write to `./data` and access `/run/user/${PUID}/pulse/native` for PulseAudio/PipeWire recording.
- Without Google Drive: set `GDRIVE_ENABLED=false`. Files stay in `data/songs/`, which you can point at a Google Drive for Desktop / rclone-synced folder.
- Everything persistent lives in `./data`: cookie, Google token, state, and local song copies. Back up this folder, and don't share it.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Log says "N skipped (download locked in Suno)" | Those songs aren't unlocked for download. On Linux, run `./sync_songs.sh` to automatically record locked songs via Chromium/PulseAudio, or unlock them on suno.com (Download → Unlock & Download). |
| `SunoAuthError: no active session` / 401 | The cookie expired or is missing `__client`. Copy a fresh cookie (step 1). |
| `check` works but returns 0 clips / odd shape | Run `dump-feed`, look at the JSON, and adjust `SUNO_FEED_PATH` (e.g. `/api/feed/?page={page}`). |
| `invalid_grant` from Google | The token expired (the app is still in "Testing" mode) or was revoked. Publish the app and run `auth-drive` again. |
| Static page says "Song not available" | The file isn't shared with "anyone with link" (set `GDRIVE_LINK_SHARING=true`, run `backfill`), or the API key's website restriction doesn't match your Pages URL. |
| Admin page says 503 | `ADMIN_PASSWORD` is empty in `.env`. |
| Lyrics show "timing is approximate" | Suno returned no word timings for that song. Run `backfill` later to retry. |
| `insufficientPermissions` with `GDRIVE_FOLDER_ID` | Run `auth-drive` again after setting the folder ID (it needs the broader scope). |
