# Catan & Cities and Knights – אפיון ארכיטקטוני ותוכנית פיתוח מלאה (v1.1)

מסמך אפיון ותוכנית פיתוח הנדסית הכולל כיסוי חוקים מלא, ארכיטקטורת מנוע נטול תלויות, מפרט בינה מלאכותית ב-3 רמות, עיצוב ממשק Polished 2D Illustrated ושלבי ביצוע.

---

## 1. תיקונים ותוספות מהסקירה הארכיטקטונית (Review Addenda)

בנוסף לכל עקרונות התוכנית המקורית (Ruleset Architecture, Sub-States של `pendingActions`, Ports, Longest Road DFS, Merchant, Knights, Aqueduct/Fortress/Merchant Guild, Metropolis Immunity, Snake Draft, Seeded PRNG, Web Worker, 500-game AI simulations ו-Auto-Save), הוטמעו התיקונים והדיוקים הקריטיים הבאים:

1. **סדר פתרון מדויק של הטלת קוביות ב-Cities & Knights:**
   - שלב א': הטלת 3 קוביות (צהובה, אדומה, קוביית אירועים) — או ערכים נבחרים אם שוחק `Alchemist` לפני ההטלה (קוביית האירועים נשארת אקראית).
   - שלב ב': **פתרון קוביית האירועים לפני ייצור משאבים ולפני 7:**
     - אם יצא שער עיר (Trade / Politics / Science): שחקנים זכאים (שרמת המסלול שלהם `L >= 1` והקובייה האדומה `<= L + 1`) שולפים קלף פיתוח **בסדר תור עם כיוון השעון** מהשחקן הפעיל. שחקן לא-פעיל שהגיע ל-5 קלפים נדרש לזרוק 1 לתחתית החפיסה מיד דרך `pendingActions`.
     - אם יצאה ספינת ברברים: הספינה מתקדמת 1 (`0→7`). בהגעה ל-7 מתבצעת **התקפת הברברים מיידית** (לפני חלוקת המשאבים/7!), ואחריה **כל האבירים על הלוח הופכים ללא-פעילים** והספינה חוזרת ל-0.
   - שלב ג': **פתרון המספר (או 7):**
     - אם יצא 7: כל שחקן עם יותר מ-`7 + 2 × cityWalls` קלפים זורק חצי (מעוגל מטה). אם עיר עם חומה נהרסה זה עתה בשלב ב', מגבלת היד כבר מעודכנת למטה. הזזת השודד והגניבה מתבצעות רק אם התקפת הברברים הראשונה כבר קרתה (כולל אם היא התרחשה זה עתה בשלב ב'!).
     - אם יצא מספר אחר: חלוקת משאבים וסחורות לפי מצב הלוח *לאחר* שלב ב', ואז בדיקת **Aqueduct** לשחקנים שקיבלו 0 משאבים ו-0 סחורות.
2. **הבדלי חוקים בין Classic ל-C&K בקלפי פיתוח:**
   - **Classic (25 קלפים):** 14 אבירים, 5 נקודות ניצחון, 2 Road Building, 2 Year of Plenty, 2 Monopoly. אסור לשחק קלף באותו תור שבו נקנה (למעט VP שנחשף בניצחון), ועד קלף אחד לא-VP בתור.
   - **C&K (54 קלפים):** מותר לשחק קלף באותו תור שנשלף, ומותר לשחק כמה קלפים שרוצים באותו תור (למעט `Alchemist` שמשוחק לפני ההטלה בלבד).
3. **סחורות וייצור ערים (C&K):**
   - רק **ערים** מייצרות סחורות: יער → 1 עץ + 1 נייר, מרעה → 1 צמר + 1 בד, הרים → 1 מחצב + 1 מטבע.
   - ערים על גבעות (לבנים) ושדות (חיטה) מייצרות **2 משאבים** (ללא סחורות).
   - סחורות ניתנות לסחר 4:1 בבנק, 3:1 בנמל כללי, 2:1 עם **Merchant Guild (רמה 3 ב-Trade)** או `Merchant Fleet`. נמלי 2:1 של משאב אינם חלים על סחורות.
4. **דיוק שמות ורמות שדרוג עיר:**
   - Trade (צהוב): 1 Market, 2 Trading House, **3 Merchant Guild (סחר 2:1 בסחורות)**, 4 Bank, 5 Great Exchange.
   - Politics (כחול): 1 Town Hall, 2 Church, **3 Fortress (אביר רמה 3)**, 4 Cathedral, 5 High Assembly.
   - Science (ירוק): 1 Abbey, 2 Library, **3 Aqueduct (משאב חופשי בהטלה ללא ייצור שאינה 7)**, 4 Theater, 5 University.
5. **תיקון Invariant #4 להריסת עיר כשהמלאי של 5 כפרים מלא:**
   - אם שחקן מחזיק 5 כפרים + עיר שנהרסת ע"י ברברים, העיר הופכת לכפר גם אם כל 5 הכפרים כבר על הלוח (כמו הנחת העיר על צידה במשחק הפיזי). לכן ה-Invariant הוא: `settlements + cities <= 9`, `cities <= 4`, ואיסור *בניית* כפר חדש כאשר `settlements >= 5`.
6. **מקרי קצה נוספים שננעלו:**
   - בתיקו להפסד מול ברברים: **כל** השחקנים שבתיקו על הכוח הנמוך ביותר (מבין אלו המחזיקים לפחות עיר אחת שאינה מטרופולין) מאבדים עיר.
   - קלף `Bishop` מאפשר הזזת שודד גם לפני התקפת הברברים הראשונה.
   - קלף `Merchant` אינו ניתן להצבה על המדבר.
   - מקסימום חומת עיר אחת לעיר (ומקסימום 3 חומות לשחקן).
   - סקריפט הפעלה מקומית `run_game.bat` להרצה מיידית בלחיצה במחשב המקומי בנוסף לפריסת GitHub Pages.

---

## 2. סטאק טכנולוגי וארכיטקטורה

- **Frontend & PWA:** React 19 + TypeScript + Vite + Tailwind CSS + SVG Board היברידי עם נכסי WebP מאוירים.
- **Headless Engine (`src/engine/`):** טהור, אימוטבילי, `applyAction(state, action)` ו-`getLegalActions(state, playerId)`, עם `SeededRng` ו-`assertStateInvariants`.
- **AI (`src/ai/`):** 3 רמות קושי (`easy`, `medium`, `hard`) בתוך Web Worker עם Watchdog Timeout (`800ms`) ו-Request Versioning (`gameId`, `actionSeq`).
- **i18n (`src/ui/i18n/`):** עברית (RTL) ואנגלית (LTR) מובנות.
- **בדיקות:** Vitest ליחידה + סימולציות AI vs AI.
- **פריסה:** GitHub Pages (דרך `.github/workflows/suno-player-pages.yml` בשורש הריפו) + הרצה מקומית (`run_game.bat` / `npm run dev`).

---

## 3. מבנה תיקיות הפרויקט

- `../.github/workflows/suno-player-pages.yml` (workflow פריסה משותף ל-GitHub Pages בשורש הריפו)
- `AGENTS.md`
- `run_game.bat`
- `docs/` (`SPEC.md`, `RULES_CLASSIC.md`, `RULES_CK.md`, `TASKS.md`, `references/`)
- `scripts/extract_assets.py` (חיתוך והמרה של הנכסים מה-Reference ל-WebP שקופים)
- `public/assets/` (`hero-bg.webp`, `tiles/`, `pieces/`, `board/`)
- `src/engine/` (`types.ts`, `constants.ts`, `rng.ts`, `board.ts`, `longestRoad.ts`, `barbarians.ts`, `knights.ts`, `progressCards.ts`, `reducer.ts`, `legalActions.ts`, `invariants.ts`, `persistence.ts`)
- `src/ai/` (`sanitize.ts`, `evaluator.ts`, `bots.ts`, `tradeAI.ts`, `botController.ts`, `worker.ts`)
- `src/ui/` (`i18n/`, `audio/sfx.ts`, `screens/`, `components/`, `pieces/`)
- `tests/` (`engine/*.test.ts`, `ai/simulation.test.ts`)

---

## 4. אבני דרך (Milestones)

- **M1:** שלד Vite+React+TS+Tailwind, נכסים חתוכים, מסך פתיחה, לובי הקמת משחק, לוח משושים SVG עם Zoom/Pan, תמיכת RTL/LTR.
- **M2:** מנוע Classic Catan מלא + בדיקות יחידה + Invariants.
- **M3:** ליבת Cities & Knights (סחורות, קוביית אירועים, ברברים, אבירים, חומות, 3 מסלולי שדרוג ומטרופולין).
- **M4:** כל 54 קלפי הפיתוח של C&K + מנגנון `pendingActions` ובדיקות לכל קלף.
- **M5:** בוטים ב-3 רמות + Web Worker + סימולציות AI vs AI.
- **M6:** HUD מלא, Modals (סחר, Flip Chart, הוראות 5 טאבים, הגדרות, ניצחון), Undo, SFX, Auto-Save, PWA, Visual QA ו-GitHub Actions.
