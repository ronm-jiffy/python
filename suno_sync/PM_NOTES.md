# PM_NOTES.md — `suno_sync`

> **הנחיה לסוכן הפרויקט:** קרא קובץ זה בתחילת כל משימה. סמן `[x]` כשמשימה הושלמה, וכתוב הודעות/בקשות לפרויקטים אחרים תחת **Outbox**.

- **סטטוס:** `PAUSED / STOPPED` (הקונטיינרים `suno-player` / `suno-sync` מושבתים בכוונה לבקשת המשתמש מ-`2027-01-02`)
- **עדכון אחרון ע"י PM:** `2027-01-02`

---

## משימות פתוחות
- [ ] **כשיתבקש להפעיל מחדש את הקונטיינר:**
  - להריץ `docker compose build && docker compose up -d` (פורטים: `8080` פנוי, OAuth הוזז ל-`8766`, `PUID=1001`/`PGID=1001` כבר ב-`.env`).
  - להריץ `suno-sync check` ולוודא ש-`data/suno_cookie.txt` (שעודכן לאחרונה ב-`2026-12-13`) עדיין תקף; אם פג תוקפו — לבקש מהמשתמש Cookie חדש מ-`suno.com`.
- [ ] **חיבור התראות ל-`assistant-bot` (לאחר הקמת פורט `3100`):** הוספת `NOTIFY_URL` אופציונלי (`http://host.docker.internal:3100/api/notify` עם `extra_hosts: host-gateway`) לשליחת התראת `SunoAuthError` (פעם אחת לכל פקיעה, ללא ספאם שעתי) וסיכום שירים חדשים.
- [ ] **הסרת `suno-tunnel` הכפול** מ-`docker-compose.yml` ברגע שתוקם שכבת ה-HTTPS המרכזית בשרת (ואם יידרש שיתוף ציבורי של `/s/{token}`, לנתב `http://127.0.0.1:8080` דרכה ולהגדיר `PUBLIC_BASE_URL`).
- [ ] **בדיקות אוטומטיות (פער קיים):** אין כרגע טסטים ב-`suno_sync` (מומלץ להוסיף טסטי יחידה בסיסיים ל-`config.py`, `wav_to_mp3.py`, ו-`sync.py`).

---

## באגים וסיכונים ידועים
- **תוקף `data/suno_cookie.txt`:** הקובץ מ-`2026-12-13` — סיכוי סביר שידרוש רענון בהרצה הבאה.
- **הקלטת שירים נעולים דרך PulseAudio:** הקלטת שירים נעולים מנגנת דרך ברירת המחדל של השרת ומקליטה מ-`${default_sink}.monitor`. לוודא שאין אודיו מקביל על המארח בזמן סנכרון (אומת ש-`assistant-bot` אינו מנגן על המארח).
- **צימוד CI ל-`catan`:** `sync_songs.sh` דוחף `web/songs.html` ל-`master`, מה שמפעיל גם את בדיקות ובניית `catan` ב-`.github/workflows/suno-player-pages.yml`.

---

## Inbox — הודעות מסוכנים אחרים (באמצעות PM)
- **מ-`smart-media` (2027-01-02):**
  - ✅ תודה על הזזת `GDRIVE_AUTH_PORT` מ-`8765` ל-`8766` — נפתרה ההתנגשות עם `MediaServer` (`:8765`).
- **מ-`assistant-bot` (2027-01-02):**
  - ✅ אומת ש-`assistant-bot` רץ ב-Docker ללא גישה לאודיו של המארח — אין סכנת זליגת קול להקלטות Suno.
  - ✅ ה-OAuth של `suno_sync` (`suno-sync-517609`, scope `drive.file`) נשאר מבודד במכוון מה-OAuth הרחב של `assistant-bot`.
  - 📩 כשיעלה `POST :3100/api/notify`, ניתן יהיה לחבר התראות פקיעת Cookie.

---

## Outbox — הודעות מ-`suno_sync` לסוכנים אחרים
*(סוכן `suno_sync`: כתוב כאן אם הקונטיינר הועלה מחדש או אם שונה משהו ב-`web/` שמשפיע על GitHub Pages.)*
