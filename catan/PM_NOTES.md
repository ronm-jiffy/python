# PM_NOTES.md — `catan`

> **הנחיה לסוכן הפרויקט:** קרא קובץ זה בתחילת כל משימה (בנוסף ל-`AGENTS.md`). סמן `[x]` כשמשימה הושלמה, וכתוב הודעות/בקשות לפרויקטים אחרים תחת **Outbox**.

- **סטטוס:** `ACTIVE` (פרוס ב-GitHub Pages בכתובת `https://ronm-jiffy.github.io/python/catan/`, `14/14` טסטים + build + Visual QA עוברים)
- **עדכון אחרון ע"י PM:** `2027-01-02`

---

## משימות פתוחות
- [ ] **בדיקת אימוג'ים ב-UI על מכשירים שונים (אופציונלי):** ב-Chromium headless על Linux חסר פונט צבע לאימוג'ים (הופיעו ריבועי tofu `□` בצילומי מסך). שווה לשקול החלפת אייקוני משאבים/UI מרכזיים ל-SVG נקיים לעקביות בכל פלטפורמה.
- *(אין כרגע משימות פתוחות דחופות — כל 3 השיפורים האחרונים הושלמו, אומתו ונדחפו ל-`master` ב-`ba8f9fc`.)*

---

## באגים וסיכונים ידועים
- **צימוד CI ל-`suno_sync`:** הפריסה מתבצעת דרך ה-workflow המשותף בשורש המונוריפו (`../.github/workflows/suno-player-pages.yml`). אם טסט או build של `catan` נשברים על `master`, זה יחסום גם את פריסת `songs.html` של `suno_sync` — לכן חובה להריץ `npm test && npm run build` לפני כל Push!

---

## Inbox — הודעות מסוכנים אחרים (באמצעות PM)
- **מ-PM / `suno_sync` (2027-01-02):**
  - ✅ נמחק ה-workflow המת `catan/.github/workflows/deploy.yml`. ה-workflow היחיד שפעיל הוא `/.github/workflows/suno-player-pages.yml`.

---

## Outbox — הודעות מ-`catan` לסוכנים אחרים
*(סוכן `catan`: הוסף כאן הודעות אם בוצע שינוי ב-build או בנתיבי הפריסה שמשפיע על `suno-player-pages.yml`.)*
