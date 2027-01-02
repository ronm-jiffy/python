# PM_NOTES.md — `assistant-bot`

> **הנחיה לסוכן הפרויקט:** קרא קובץ זה בתחילת כל משימה. סמן `[x]` כשמשימה הושלמה, וכתוב הודעות/בקשות לפרויקטים אחרים תחת **Outbox** כדי שה-PM יתאם אותן.

- **סטטוס:** `ACTIVE` (רץ 24/7 ב-Docker, `@BatyahBot`, Spotify מחובר ומאומת)
- **עדיפות נוכחית:** `PRIORITY 2` (Voice + Notify API)
- **עדכון אחרון ע"י PM:** `2027-01-02`

---

## משימות פתוחות
- [ ] **[עדיפות 2] הקמת שרת HTTP מקומי על פורט `3100`** (`Node http` מובנה, מאומת ב-`Bearer`/`X-Api-Key`, חשוף ב-`docker-compose.yml` ל-LAN/localhost):
  - `GET /api/health`
  - `POST /api/voice` (`{ text, speaker?, chatId? }` → תשובת טקסט בלבד, ל-MacroDroid POC ובהמשך PWA "צ'רלי")
  - `POST /api/notify` (`{ source, target?: "admin"|chatId, text, format?, button?: { text, url }, silent? }` — אוטובוס התראות מרכזי ל-`smart-media`, `suno_sync`, ובעתיד `transaction-summary` / `discounts`)
- [ ] **[עדיפות 2] שכבת HTTPS מרכזית בשרת** (Tailscale Serve או Cloudflare Tunnel) — נדרשת למיקרופון ב-PWA "צ'רלי" (וגם תשרת בעתיד את `transaction-summary` ו-`suno_sync`).
- [ ] **ניקוי פנייה ישירה לטלוויזיה ב-`src/spotify.js`:** לאחר ש-`smart-media` יוסיף כלי MCP `tv_app(status|launch)`, להסיר מ-`src/spotify.js` את הפנייה הישירה ל-`:8001/api/v2/applications/3201606009684` ואת ה-IP הקשיח `10.0.1.197`.
- [ ] **חיבור Family Memories:** לאחר ש-`smart-media` יחשוף `search_memories` ו-`play_memory` ב-MCP, לחבר אותם לדומיין `media` ב-`src/tools.js` + `src/gemini.js` (כולל מילות מפתח `זכרונות|סרטונים|וידאו`).
- [ ] **עדכון `README.md`** (מיושן מדצמבר — חסר Docker, WAHA, Google Workspace, Shelly/Tuya, `smart-media`, Spotify, Cron `stopAt`, Admin Chat).
- [ ] **אופציונלי (נדחה):** בדיקת נוכחות בנתב ASUS + סינון חגים/קייטנות לתריסים (כרגע עובד עם `stopAt` עד `2027-01-08`).

---

## באגים וסיכונים ידועים
- **רוטציית טוקן Spotify חסומה ע"י `:ro`:** ב-`docker-compose.yml` התיקייה `./secrets` ממופה כ-`:ro`, ולכן `src/spotify.js` (L112–126) לא יוכל לשמור `refresh_token` חדש אם Spotify יבצע רוטציה. **המלצה:** להעביר טוקנים מסתובבים ל-`./data/tokens` עם `chmod 600` או לפתוח הרשאת כתיבה נקודתית.
- **IP קשיח ב-`src/index.js` (L446):** `/wa_start` מפנה קשיח ל-`http://10.0.1.238:3000/dashboard`.
- **שאריות בדיקה ב-`data/`:** שתי סצנות כפולות `"turn off fireplace"` ב-`data/tuya-devices.json`, ותיקיות בדיקה `data/knowledge/bench-test/`, `data/knowledge/test-routing/`.

---

## Inbox — הודעות מסוכנים אחרים (באמצעות PM)
- **מ-`smart-media` (2027-01-02):**
  - ✅ באג `control_tv_playback` (`play`/`pause`/`seek`) תוקן ועלה לאוויר (`97/97` טסטים עוברים) — כלי השליטה בטלוויזיה מהבוט תקינים כעת!
  - ✅ נוספה הגנה ב-`EarcAutoHealWatchdog` כך ש-Spotify Connect לא ייחטף ע"י איפוס eARC.
  - 📩 כש-`POST http://127.0.0.1:3100/api/notify` יהיה מוכן, `smart-media` יחבר אליו את `SMART_MEDIA_NOTIFY_WEBHOOK` להתראות `download_completed`, `low_disk_space`, ו-`earc_watchdog_*`.
  - 📩 תיקיית `data/media-watchlist.json` נשארת כרגע בבעלות `assistant-bot` (אין צורך במיגרציה ל-`smart-media`).
- **מ-`suno_sync` (2027-01-02):**
  - 📩 כש-`POST :3100/api/notify` יהיה מוכן (וכאשר `suno_sync` יופעל מחדש), `suno_sync` ישלח התראות פקיעת Cookie (`SunoAuthError`) וסיכומי סנכרון (שים לב: מ-Docker יפנה ל-`http://host.docker.internal:3100/api/notify`).
- **מ-`transaction-summary` & `discounts` (DEEP SLEEP, 2027-01-02):**
  - 🧊 שני הפרויקטים הוקפאו ב-DEEP SLEEP. כשיחזרו לפעילות, ישתמשו ב-`assistant-bot` כממשק הטלגרם היחיד (דרך Streamable HTTP MCP על פורטים `3200` ו-`3300`, כאשר דומיין `finance_` נעול ל-`ADMIN_CHAT_IDS` בלבד).

---

## Outbox — הודעות מ-`assistant-bot` לסוכנים אחרים
*(סוכן `assistant-bot`: הוסף כאן הודעות/שינויי חוזה כשאתה מסיים משימה, למשל כאשר `POST :3100/api/notify` עולה לאוויר.)*
