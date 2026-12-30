# AGENTS.md – הנחיות עבודה לפרויקט Catan & Cities and Knights

## עקרונות ארכיטקטורה חובה
1. **הפרדה מוחלטת בין מנוע ל-UI:** כל לוגיקת החוקים, ניהול המצב, ולידציית מהלכים וחישובי נקודות נמצאים אך ורק תחת `src/engine/` ללא שום תלות ב-React, DOM או Browser APIs.
2. **דטרמיניזם מלא:** כל אקראיות במנוע חייבת לעבור דרך `SeededRng` (`src/engine/rng.ts`) כדי לאפשר שחזור מלא (Replay) ובדיקות עקביות.
3. **אפס דליפת מידע לבוטים:** הבוטים תחת `src/ai/` מקבלים אך ורק `PlayerViewState` מסונן מ-`sanitizeStateForPlayer(state, playerId)`.
4. **Invariants בכל שינוי מצב:** כל בדיקת מנוע וכל הרצת סימולציה חייבות להריץ `assertStateInvariants(state)` לאחר כל `applyAction`.
5. **תמיכת GitHub Pages / Sub-Path:** כל טעינת נכסים מ-`public/assets/` חייבת להשתמש ב-`import.meta.env.BASE_URL` (לעולם לא נתיב אבסולוטי המתחיל ב-`/assets/`).
6. **RTL / LTR:** כל טקסט גלוי למשתמש עובר דרך קובצי `src/ui/i18n/he.ts` ו-`en.ts`. יחסי סחר (`4:1`, `3:1`, `2:1`) ומונים (`5/7`) עטופים ב-`dir="ltr"`.

## תהליך עבודה ובקרת איכות
- לעדכן סטטוס משימות ב-`docs/TASKS.md` בסיום כל אבן דרך.
- להריץ `npm test` ו-`npm run build` לאחר כל תוספת מהותית ולוודא 0 שגיאות TypeScript ו-100% הצלחה בבדיקות.
- לאחר כל שינוי GUI משמעותי, להריץ בדיקה ויזואלית (Visual QA) במובייל Portrait (`390×844`), מובייל Landscape (`844×390`) ודסקטופ (`1440×900`) בעברית (RTL) ובאנגלית (LTR).
