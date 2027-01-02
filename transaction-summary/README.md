# Transaction Summary (מערכת מעקב הכנסות והוצאות חודשיות)

מערכת אוטומטית להפקת דו"ח חודשי של הכנסות והוצאות לפי קטגוריות מכל החשבונות והכרטיסים:
- **בנק הפועלים** (עו"ש כולל ביט, פייבוקס, העברות בנקאיות ומשיכות מזומן)
- **כרטיסי אשראי:** ישראכרט, אמריקן אקספרס, כאל ומקס

## הגדרה ראשונית

1. העתק את קובץ תבנית המשתנים:
   ```bash
   cp .env.example .env
   ```
2. מלא ב-`.env` את פרטי ההתחברות (הקובץ נמצא ב-`.gitignore` ונשמר לוקאלית בלבד על השרת).
3. ודא שמסד הנתונים והדפדפן מוכנים:
   ```bash
   pnpm db:init
   pnpm scrape:browser-check
   ```

## פקודות זמינות (שלב 1 — בדיקת משיכה)

```bash
# בדיקת משיכה מבנק הפועלים בלבד (חודשיים אחורה כברירת מחדל)
pnpm scrape:probe --provider hapoalim

# בדיקת משיכה לחברות האשראי
pnpm scrape:probe --provider isracard
pnpm scrape:probe --provider amex
pnpm scrape:probe --provider cal
pnpm scrape:probe --provider max

# הרצה על כל המוסדות שמוגדרים ב-.env
pnpm scrape:probe

# אפשרויות נוספות
pnpm scrape:probe --provider hapoalim --months 3 --extra-info
pnpm scrape:probe --provider hapoalim --no-db   # בדיקה ללא שמירה ל-SQLite
```

## אבטחה
- הקובץ `.env` ותיקיית `data/` (כולל `transactions.db`, צילומי מצב גולמיים וצילומי מסך לדיבאג) מוחרגים מ-Git.
