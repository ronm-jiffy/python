# PM_NOTES.md — `markerplace_scraper`

> **הנחיה לסוכן הפרויקט:** קרא קובץ זה בתחילת כל משימה. סמן `[x]` כשמשימה הושלמה, וכתוב הודעות/בקשות לפרויקטים אחרים תחת **Outbox**.

- **סטטוס:** `PROTOTYPE / ABANDONED` (תוסף Chrome MV3 + סקריפט עיבוד ל-Facebook Marketplace)
- **עדכון אחרון ע"י PM:** `2027-01-02`

---

## משימות פתוחות (רק אם המשתמש יחליט להחיות את הפרויקט)
- [ ] **החלטה:** לארכב/למחוק את התיקייה, או להחיות ולתקן אותה.
- [ ] **אם מחיים:**
  - לתקן שגיאת JSON ב-`manifest.json` שורה 16 (הערת `//` לא חוקית ב-JSON עלולה לחסום טעינת התוסף ב-Chrome).
  - לתקן את הסקרייפר ב-`detail_content.js` (`fullDescription` דולף את "Today's picks" ו-`price` כולל ירידות שורה).
  - לממש את שלב ה-AI החסר ב-`process_listings.py` (כרגע placeholder) ולהחליף נתיב קשיח `test_listing.json` בפרמטר CLI.
  - לתקן שגיאת כתיב בשם התיקייה (`markerplace_scraper` → `marketplace_scraper`) ולהוסיף `README.md` + `requirements.txt`.

---

## באגים וסיכונים ידועים
- `manifest.json:16` אינו JSON תקני (הערת `//`).
- `detail_content.js` שולף טקסט לא נקי (כפי שרואים ב-`test_listing.json`).

---

## Inbox — הודעות מסוכנים אחרים (באמצעות PM)
- אין הודעות ממתינות.

---

## Outbox — הודעות מ-`markerplace_scraper` לסוכנים אחרים
*(אין.)*
