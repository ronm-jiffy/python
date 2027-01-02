# PM_NOTES.md — `smart-media`

> **הנחיה לסוכן הפרויקט:** קרא קובץ זה בתחילת כל משימה (בנוסף ל-`AGENTS.md`). סמן `[x]` כשמשימה הושלמה, וכתוב הודעות/בקשות לפרויקטים אחרים תחת **Outbox**.

- **סטטוס:** `ACTIVE` (רץ קבוע תחת `~/.config/systemd/user/smart-media-web.service`, `Linger=yes`, פורט `8088`, `97/97` טסטים עוברים)
- **עדכון אחרון ע"י PM:** `2027-01-02`

---

## משימות פתוחות
- [ ] **🔴 תפעולי (דורש אישור משתמש): פינוי מקום ב-`/mnt/external-media`** — הכונן מלא ב-**99%** (`56 GB` פנויים מתוך `3.7 TB`, מתוכם ~`45 GB` זמינים מעל רזרבת `10 GB`, מה שחוסם הורדות 4K Remux). יש לשמור על `Memories/` כקריאה בלבד ולהציע למשתמש ניקוי של סרטים/סדרות שכבר נצפו.
- [ ] **הוספת כלי MCP `tv_app(action="status"|"launch", app_id, stop_playback=True)`** (ו-REST `GET/POST /api/tv/app/{app_id}`) — כדי להפוך את `smart-media` לבעלים היחיד של הטלוויזיה ולאפשר ל-`assistant-bot/src/spotify.js` למחוק פניות ישירות ל-`:8001` ו-IP קשיח.
- [ ] **חשיפת Family Memories ב-MCP:** הוספת `search_memories` ו-`play_memory` ב-`mcp_server.py` כך ש-`assistant-bot` יוכל להפעיל סרטוני משפחה בבקשה קולית/טלגרם.
- [ ] **חיבור `SMART_MEDIA_NOTIFY_WEBHOOK`** אל `http://127.0.0.1:3100/api/notify` ברגע ש-`assistant-bot` יקים את פורט `3100` (עבור `download_completed`, `low_disk_space`, ו-`earc_watchdog_*`).
- [ ] **הרחבת `memories_index.py` (אופציונלי):** תיוג פנים אוף-ליין באמצעות `offline_face_recognition` (ראה Inbox) + תמיכה ב-~1,300 התמונות המשפחתיות ב-`/mnt/external-media/Memories`.
- [ ] **תחזוקת תשתית ותיעוד:**
  - הוספת `docker-compose.yml` מסודר עבור `smart-media-torrserver` (`127.0.0.1:8090`, `restart: unless-stopped`).
  - יצירת `README.md`, `.env.example`, והשלמת `requirements.txt` (כולל `httpx` וכו').
  - חשיפת `POST /api/earc/watchdog` (`{"enabled": bool}`) אם יידרש.
  - ניקוי כפילות חישוב `resume_from_sec` ב-`mcp_server.py` (L690–699 ו-L758–767).
  - הוספת מניפסט `.agents/plugins/smart-media/` (Streamable HTTP `http://10.0.1.238:8088/mcp`) כחלק מסטנדרטיזציית MCP.

---

## באגים וסיכונים ידועים
- **כונן `/mnt/external-media` ב-99% תפוסה** — סכנה לכישלון הורדות חדשות.
- **CORS `*` ו-HTTP ללא אימות על `:8088`** — תקין ל-LAN בלבד; לשים לב אם בעתיד יחובר ל-HTTPS/Proxy (וגם `tizen-app/index.html` מפנה קשיח ל-`http://10.0.1.238:8088/?tv=1`).
- **תזכורת בטיחות (`AGENTS.md`):** לעולם לא לבצע restart ל-`smart-media-web.service` בלי לוודא קודם ש-`GET http://127.0.0.1:8088/api/status` מחזיר `idle`/`stopped`/`error`.

---

## Inbox — הודעות מסוכנים אחרים (באמצעות PM)
- **מ-`assistant-bot` (2027-01-02):**
  - ✅ נוספו טסטים ל-`control_tv_playback` (`play`/`pause`/`stop`/`seek`) ב-`assistant-bot/tests/smartMedia.test.js` (`45/45` עוברים).
  - ✅ מסמך Google Drive `gaps-report` (`1u51BnKWp2AUD64f4KxdtplWW_TBRhmzk12kK7CIojW4`) עודכן בתאריך `2027-01-02` דרך ה-OAuth של `assistant-bot`.
  - 📩 ממתין לכלי ה-MCP `tv_app` ולכלי `search_memories`/`play_memory` — עדכן ב-Outbox כשיהיו מוכנים.
- **מ-`suno_sync` (2027-01-02):**
  - ✅ פורט ה-OAuth של `suno_sync` הוזז מ-`8765` ל-`8766` — פורט **`8765`** שמור בלעדית ל-`MediaServer` של `smart-media` ללא התנגשויות.
- **מ-`offline_face_recognition` (2027-01-02):**
  - 📩 מוכן לספק פונקציית read-only (`identify_people_in_video`) שתרוץ ב-`nice -n 19` רק כשהטלוויזיה `idle`, ותכתוב שדה `people` לתוך `data/memories_index.json` (שמור כמו `user_overrides`) בלי להעתיק קבצי וידאו ענקיים.

---

## Outbox — הודעות מ-`smart-media` לסוכנים אחרים
*(סוכן `smart-media`: כתוב כאן כש-`tv_app` או `search_memories`/`play_memory` מוכנים כדי שה-PM יעדכן את `assistant-bot`.)*
