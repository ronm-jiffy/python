# PM_NOTES.md — לוח ניהול הפרויקטים המרכזי (`batyah-server`)

> **תפקיד הקובץ:** נקודת התיאום המרכזית בין כל סוכני הפרויקטים תחת `/home/misgav/projects`.
> **פרוטוקול עבודה לכל סוכן פרויקט:**
> 1. בתחילת עבודה בתיקיית פרויקט — קרא את `<project>/PM_NOTES.md`.
> 2. בדוק את סעיפי **באגים וסיכונים** ו-**Inbox (הודעות מסוכנים אחרים)**.
> 3. בסיום משימה — סמן `[x]` עם תאריך, וכתוב עדכונים/בקשות לפרויקטים אחרים תחת **Outbox** כדי שמנהל הפרויקטים (PM) יעביר אותם לתיקיות הרלוונטיות.

**עדכון אחרון ע"י PM:** `2027-01-02`

---

## סדרי עדיפויות גלובליים (מהמשתמש)
- **עדיפות 1 (הושלמה היום, 2027-01-02):** חיבור Spotify ב-`assistant-bot` + תיקוני באגים/תשתית/Git בכל הפרויקטים הפעילים.
- **עדיפות 2 (הבא בתור):** `assistant-bot` — הוספת `POST /api/voice` ("צ'רלי") + `POST /api/notify` על פורט `3100` (+ שכבת HTTPS מרכזית `Tailscale Serve` / `Cloudflare Tunnel`).
- **כבויים בכוונה עד לבקשה:** `suno_sync` (Docker), `minecraft-mcp` (Docker).
- **DEEP SLEEP (מוקפאים):**
  - `transaction-summary` (מעקב הכנסות והוצאות — שלד שלב 1 מקומט, מוקפא).
  - `discounts` (מערכת חיפוש הנחות — תכנון בלבד בשיחה `921904df`, ללא תיקייה עדיין, מוקפא).

---

## מפת פורטים מאוחדת (`batyah-server` / `10.0.1.238`)
| פורט | שירות | סטטוס | הערות |
|---|---|---|---|
| `3000` | `waha` (WhatsApp) | פעיל | Docker (LAN) |
| `3100` | `assistant-bot` (`/api/health`, `/api/notify`, `/api/voice`) | מתוכנן (עדיפות 2) | מרכז התראות + קול לכל הפרויקטים |
| `3200` | `transaction-summary` (`/mcp`, `/unlock/:token`, Web) | DEEP SLEEP | HTTP MCP + 2FA טביעת אצבע |
| `3300` | `discounts` (`/mcp`, PWA עתידי) | DEEP SLEEP | HTTP MCP (מתוכנן ב-Node/TS) |
| `8080` | `suno-player` | כבוי | פנוי |
| `8088` | `smart-media` (Web UI + REST + `/mcp`) | פעיל | `smart-media-web.service` (systemd קבוע) |
| `8090` | `smart-media-torrserver` | פעיל | Loopback `127.0.0.1` |
| `8765` | `smart-media` `MediaServer` | דינמי בניגון | שמור ל-`smart-media` בלבד |
| `8766` | `suno-sync auth-drive` | חד-פעמי | הוזז מ-`8765` למניעת התנגשות |
| `25565`, `19132-19133`, `127.0.0.1:25575` | `minecraft-mcp` | כבוי | LAN בלבד (לעולם לא חשוף החוצה) |

---

## אינדקס קבצי `PM_NOTES.md` לפי פרויקט
| פרויקט | סטטוס | קישור |
|---|---|---|
| `assistant-bot` | פעיל (עדיפות 2: Voice + Notify) | `assistant-bot/PM_NOTES.md` |
| `smart-media` | פעיל (התראת דיסק 99%!) | `smart-media/PM_NOTES.md` |
| `catan` | פעיל / פרוס ב-Pages | `catan/PM_NOTES.md` |
| `suno_sync` | כבוי לבקשת המשתמש | `suno_sync/PM_NOTES.md` |
| `minecraft-mcp` | כבוי לבקשת המשתמש | `minecraft-mcp/PM_NOTES.md` |
| `offline_face_recognition` | כלי משלים (On-Demand) | `offline_face_recognition/PM_NOTES.md` |
| `transaction-summary` | **DEEP SLEEP** | `transaction-summary/PM_NOTES.md` |
| `roblox-catch` | שלם (`v2`, Windows) | `roblox-catch/PM_NOTES.md` |
| `roblox-mcp` | Windows-only | `roblox-mcp/PM_NOTES.md` |
| `markerplace_scraper` | אב-טיפוס נטוש | `markerplace_scraper/PM_NOTES.md` |
