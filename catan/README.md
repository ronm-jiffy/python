# Catan & Cities and Knights

גרסת Web / PWA מלאה של **קטאן קלאסי (Classic Catan)** וההרחבה **ערים ואבירים (Cities & Knights)** עם 3 רמות בינה מלאכותית, ממשק דו-לשוני מלא (עברית RTL ואנגלית LTR), שמירה אוטומטית ועבודה ב-Offline.

## גרסה חיה (GitHub Pages)
- **Live URL:** https://ronm-jiffy.github.io/python/catan/

## הרצה מקומית (Local Run)
- **Windows:** לחיצה כפולה על `run_game.bat` — פותח אוטומטית את שרת המשחק ואת הדפדפן בכתובת `http://localhost:5173`.
- **Linux / macOS (Bash):**
  ```bash
  cd catan
  npm install
  npm run dev
  ```
- **Windows (PowerShell):**
  ```powershell
  npm install
  npm run dev
  ```

## בדיקות ו-Build
```bash
npm test        # בדיקות יחידה + סימולציות AI vs AI עם בדיקת Invariants בכל צעד
npm run build   # בדיקת TypeScript ובניית גרסת Production ל-dist/
```

## מבנה הפרויקט
- `src/engine/` – מנוע משחק טהור (Headless) ללא תלויות UI, כולל `SeededRng` ו-`assertStateInvariants`.
- `src/ai/` – בוטים ב-3 רמות (`easy`, `medium`, `hard`) בתוך Web Worker עם `sanitizeStateForPlayer` ו-Watchdog Timeout.
- `src/ui/` – מסכים (`HomeScreen`, `SetupLobby`, `GameScreen`, `VictoryScreen`), לוח משושים SVG היברידי (`HexBoard`) עם נכסי WebP מאוירים, חלונות קופצים (`TradeModal`, `CityFlipChartModal`, `RulesModal`, `SettingsModal`), סאונד Web Audio ותרגומי `he`/`en`.
- `docs/` – `SPEC.md`, `RULES_CLASSIC.md`, `RULES_CK.md`, `TASKS.md` ותמונות ה-Reference.
