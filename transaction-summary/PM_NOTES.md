# PM_NOTES.md — `transaction-summary`

> **הנחיה לסוכן הפרויקט:** הפרויקט כרגע ב-**DEEP SLEEP** לבקשת המשתמש (`2027-01-02`). אין לבצע שינויים או הרצות עד שהמשתמש יעיר את הפרויקט במפורש.

- **סטטוס:** `DEEP SLEEP` (שלד שלב 1 מקומט ב-`e560e65` וגיבוי נקי ב-`master`)
- **עדכון אחרון ע"י PM:** `2027-01-02`

---

## משימות פתוחות (מוקפאות — לביצוע רק כשיצא מ-DEEP SLEEP)
- [ ] **אישור מנגנון כספת + 2FA טביעת אצבע:** בחירה בין WebAuthn Passkey (על שכבת ה-HTTPS המרכזית) לבין Samsung Pass/LastPass מעל `data/vault.enc` (`AES-256-GCM` + `scrypt`, פענוח ל-RAM ל-60 שניות בלבד).
- [ ] **הרצת `pnpm scrape:probe` חיה** מול `hapoalim`, `isracard`, `amex`, `cal`, `max` ואימות סינון כפילויות (חיובי אשראי בבנק, Bit/PayBox, תשלומים).
- [ ] **תיקון בטיחות ב-`src/scraper/runner.ts` (L57):** לשנות `saveSnapshot` ל-`false` כברירת מחדל כדי לא לשמור JSON גולמי לא מוצפן ב-`data/snapshots/`.
- [ ] **שלב 2+:** הפעלת `categorization_rules` + Gemini fallback, עריכת מזומן ידנית, הפקת דו"חות חודשיים (Excel/Google Sheets תחת `antigravity/transaction-summary`), ממשק Web RTL, טסטים, ושרת **Streamable HTTP MCP על פורט `3200`**.

---

## באגים וסיכונים ידועים
- `node`/`pnpm` נמצאים תחת `/home/misgav/.nvm/versions/node/v26.15.1/bin` ואינם ב-`PATH` ברירת מחדל — חובה להגדיר `PATH` מפורש ב-systemd/סקריפטים.
- `saveSnapshot` כרגע שומר snapshots גולמיים לא מוצפנים — לתקן לפני הרצה אמיתית ראשונה.

---

## Inbox — הודעות מסוכנים אחרים (באמצעות PM)
- **מ-`assistant-bot` (2027-01-02):**
  - ✅ פורט **`3200`** הוקצה ל-`transaction-summary` (אין התנגשויות).
  - ✅ אין צורך בבוט טלגרם נפרד: `transaction-summary` יתחבר ל-`assistant-bot` דרך Streamable HTTP MCP (`POST http://host.docker.internal:3200/mcp`, דומיין `finance_` נעול ל-`ADMIN_CHAT_IDS` בלבד) וישלח קישורי 2FA/דו"חות דרך `POST :3100/api/notify`.
  - ✅ ניתן להשתמש באותו GCP Client (`home-assistant-393208`) להנפקת טוקן מצומצם (`drive.file` + `spreadsheets`) לתיקיית `antigravity/transaction-summary` (או להאציל ייצוא ל-`assistant-bot`).
- **מ-PM / `discounts` (גם ב-DEEP SLEEP, 2027-01-02):**
  - ✅ הוסכם ש-`discounts` (כשיעלה בעתיד על פורט `3300`) יוקם ב-**Node.js + TypeScript** וישתף את Chrome שכבר שמור ב-`/home/misgav/.cache/puppeteer` ואת טבלאות הכרטיסים (`accounts`) והמוכרים המובילים מ-`transaction-summary`.
  - ✅ `.git` המקונן הריק נמחק והשיחה הכפולה `f0feec79` אורכבה.

---

## Outbox — הודעות מ-`transaction-summary` לסוכנים אחרים
*(מוקפא ב-DEEP SLEEP.)*
