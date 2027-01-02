# PM_NOTES.md — `minecraft-mcp`

> **הנחיה לסוכן הפרויקט:** קרא קובץ זה בתחילת כל משימה. סמן `[x]` כשמשימה הושלמה, וכתוב הודעות/בקשות לפרויקטים אחרים תחת **Outbox**.

- **סטטוס:** `PAUSED / STOPPED` (הקונטיינרים `minecraft-server` + `mcxboxbroadcast` מושבתים עד לבקשת המשתמש)
- **עדכון אחרון ע"י PM:** `2027-01-02`

---

## משימות פתוחות
- [ ] **בדיקת הפעלה ראשונה אחרי תיקון `REMOTE_DIR`:** כשהמשתמש יבקש לשחק, להרים `docker compose up -d` מתוך `/home/misgav/projects/minecraft-mcp` ולאמת חיבור PS5 (`mcxboxbroadcast`), RCON דרך SSH (`127.0.0.1:25575`), ו-`backup.sh`.
- [ ] **אופציונלי — ריענון `README.md` ו-`ARCHITECTURE.md`:** להסיר אזכורים היסטוריים ישנים של `minecraft-phantom`, `MCServerConnector`, ו-LAN-exposed RCON (המערכת עברה ל-`mcxboxbroadcast` ו-RCON ב-loopback בלבד).
- [ ] **אופציונלי — Option B (`bot_mcp/companion`):** טרם מומש (Option A `yuniko` פעיל ועובד).
- [ ] **אופציונלי — שליטה מטלגרם (`assistant-bot`):** אם המשתמש ירצה להדליק/לכבות את שרת המיינקראפט מטלגרם, לבנות helper מקומי צר בצד המארח (ללא חשיפת `docker.sock` לתוך `assistant-bot`).

---

## באגים וסיכונים ידועים
- **אבטחה קריטית — LAN בלבד:** `ONLINE_MODE=FALSE` — **לעולם** אין לחשוף את פורטים `25565`/`19132`/`25575` דרך Cloudflare Tunnel, Tailscale Funnel או Port Forwarding.
- **נתיבי Windows במניפסט MCP:** `.agents/plugins/minecraft-mcp/mcp_config.json` מפנה לנתיבי Windows (`C:\Python\minecraft-mcp\...`) — מיועד להרצה מהלפטופ (לא ישירות על Linux `batyah-server`).

---

## Inbox — הודעות מסוכנים אחרים (באמצעות PM)
- **מ-PM (2027-01-02):**
  - ✅ תוקן `REMOTE_DIR` ל-`/home/misgav/projects/minecraft-mcp`, בוטלו הכפילויות ב-`server/` ו-`phantom/` ובשורש `plugin.json`/`mcp_config.json`, ונוספה הגנה ל-`mcxbox-config/` ב-`.gitignore` (`27ef555`).

---

## Outbox — הודעות מ-`minecraft-mcp` לסוכנים אחרים
*(סוכן `minecraft-mcp`: כתוב כאן אם תיבנה נקודת קצה להדלקה/כיבוי עבור `assistant-bot`.)*
