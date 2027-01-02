# TASKS.md – מעקב ביצוע לפי אבני דרך

## M0: תכנון ותשתית
- [x] קריאת האפיון מ-Google Drive וסקירת פערים/תיקונים
- [x] כתיבת `AGENTS.md`, `docs/SPEC.md`, `docs/RULES_CLASSIC.md`, `docs/RULES_CK.md`, `docs/TASKS.md`
- [x] התקנת Node.js והקמת פרויקט Vite + React + TypeScript + Tailwind + Vitest
- [x] חיתוך ואופטימיזציה של נכסי התמונה (`public/assets/`) מתמונות ה-Reference

## M1: שלד, תפריטים ולוח משושים
- [x] תמיכת שפות מלאה `he.ts` (RTL) ו-`en.ts` (LTR) (`src/ui/i18n/translations.ts`)
- [x] מסך פתיחה (HomeScreen) עם רקע Hero, Continue, New Game, Rules, Stats, Settings
- [x] לובי הקמת משחק (SetupLobby): מצב משחק, 3-4 שחקנים/בוטים, רמות קושי, הגדרות מתקדמות
- [x] לוח משושים SVG היברידי עם נמלים, מספרי אריחים, מסלול ברברים, Zoom/Pan ו-Ghost Preview

## M2: מנוע Classic Catan מלא
- [x] קואורדינטות Axial, בניית גרף (19 משושים, 54 צמתים, 72 צלעות) ומחולל מפה מאוזנת/אקראית/קלאסית
- [x] `SeededRng` + `assertStateInvariants`
- [x] Snake Draft, הטלת קוביות, ייצור משאבים, בנק, 7 ושודד (כולל Friendly Robber)
- [x] בנייה (דרך, כפר, עיר), סחר בנק/נמלים/שחקנים, קלפי פיתוח קלאסיים (25), Longest Road, Largest Army, ניצחון 10 VP
- [x] בדיקות יחידה מלאות ל-Classic Catan

## M3: ליבת Cities & Knights
- [x] סחורות, הצבת עיר בפתיחה, קוביית אירועים, שליפת קלפי פיתוח ומגבלת 4 קלפים
- [x] מסלול ברברים, התקפת ברברים (ניצחון/תיקו/הפסד/חסינות מטרופולין/איפוס אבירים)
- [x] אבירים (רמות 1-3, הפעלה, שדרוג, תזוזה, עקירה, גירוש שודד)
- [x] חומות עיר, 3 מסלולי שדרוג, Aqueduct / Fortress / Merchant Guild ומטרופולין (רמות 4-5)
- [x] בדיקות יחידה מלאות לליבת C&K

## M4: כל 54 קלפי הפיתוח של C&K
- [x] מימוש 18 קלפי Trade + `pendingActions`
- [x] מימוש 18 קלפי Politics + `pendingActions`
- [x] מימוש 18 קלפי Science + `pendingActions`
- [x] בדיקות יחידה לקלפים ומקרי קצה

## M5: בוטים ב-3 רמות + סימולציות
- [x] `sanitizeStateForPlayer` + `evaluator` + `tradeAI`
- [x] `easyBot`, `mediumBot`, `hardBot` (Turn-level Beam Search + Opponent Modeling + Counter-Offers)
- [x] הרצה ב-Web Worker עם Watchdog Timeout ו-Race Condition Guard
- [x] טורניר סימולציה אוטומטי (AI vs AI) עם 0 Deadlocks ו-100% Invariants

## M6: HUD, Modals, SFX, שמירה, PWA ו-Visual QA
- [x] HUD עליון ותחתון מותאמי מובייל (Portrait/Landscape) ודסקטופ + Tap-to-Preview + Action Feed + Undo
- [x] Modals: TradeModal (כולל סחר נכנס מבוט), CityFlipChart, KnightPopover, RulesModal (5 טאבים + חיפוש), SettingsModal, VictoryScreen
- [x] Web Audio SFX (6 אירועים), Auto-Save + Export/Import JSON, ErrorBoundary, קיצורי מקלדת
- [x] PWA Manifest + Service Worker + אייקונים + GitHub Actions CI/CD (דרך `../.github/workflows/suno-player-pages.yml` בשורש הריפו) + `run_game.bat`
- [x] בדיקת צילומי מסך Visual QA (390×844, 844×390, 1440×900, HE/EN)

## שיפורי UX, לוח וחוקים (Post-M6)
- [x] יד קלפים מאוירת ומוגדלת (`PlayerCardHand` ב-`src/ui/components/PlayerCardHand.tsx`) למשאבים, סחורות וקלפי פיתוח
- [x] אישור פעולות לוח בלחיצה כפולה (Double-click board confirmation ב-`HexBoard` / `GameScreen`) בנוסף ל-Tap-to-Preview
- [x] חלוקת משאבי פתיחה אוטומטית בהצבת הכפר/עיר השנייה בשלב ה-Setup + אפקט סאונד (SFX) ובדיקות יחידה ב-Classic וב-C&K
