# דוח ממצאים — סיום שלב 3 (מנוע חיפוש, דירוג איכות, P2P ב-RAM, Fail-Fast וכתוביות עברית)

**תאריך:** 2026-12-28  
**החלטת Go / No-Go:** ✅ **GO מלא — חיפוש, דירוג איכות חכם ל-QE65Q80T, הזרמת P2P ב-RAM (0 כתיבות לדיסק), Fail-Fast אוטומטי וכתוביות עברית עובדים מקצה לקצה מול הטלוויזיה**

## 1. החלטת ארכיטקטורה מרכזית (TorrServer ב-RAM לעומת `libtorrent`)
- נפרס מנוע **TorrServer MatriX.153** כקונטיינר Docker מקומי (`127.0.0.1:8090`, ללא חשיפה לרשת) במצב **RAM Ring-Buffer בלבד** (`UseDisk: false`, `CacheSize: 128 MB`, `RemoveCacheOnDrop: true`).
- **למה זה עדיף על `libtorrent` ל-`/dev/shm`:** קובץ 4K UHD Remux אמיתי שוקל `40–95 GB` בעוד `/dev/shm` ב-NUC הוא `7.6 GB`. עם TorrServer ב-RAM Ring-Buffer, הצלחנו להזרים בזמן אמת קובץ **`77.38 GB` 4K UHD Blu-Ray Remux** עם **אפס כתיבה לדיסק** וצריכת זיכרון לאחר סיום של **`35.7 MiB`** בלבד (`0.22%` CPU).

## 2. מה נבנה בשלב 3
- [media_search.py](file:///c:/Python/smart-media/media_search.py) — חיפוש סרטים/סדרות וזמן ריצה מדויק (Cinemeta), שליפת טורנטים מ-Torrentio + תמיכה מודולרית ב-Prowlarr (`SMART_MEDIA_PROWLARR_URL`).
- [quality_scorer.py](file:///c:/Python/smart-media/quality_scorer.py) — מנוע ניקוד מותאם אישית ל-**Samsung QE65Q80T + Sennheiser Ambeo Plus**:
  - **חסימה קשיחה:** `Dolby Vision ONLY` (ללא HDR10/HDR10+), **`AV1`** (שנתגלה בזמן אמת כתוצאה #1 של Torrentio ואינו נתמך בחומרה ב-Tizen 5.5!), `CAM/TS/Screener`, וטורנטים עם `0` seeders.
  - **דירוג שקוף:** רזולוציה (`2160p` עם הבחנה בין `2160p` אמיתי ל-`1080p UHD BluRay`), העדפה ל-`HDR10+` > `HDR10` (כולל אישור Hybrid `DV+HDR10+`), Bitrate משוער מול אורך הסרט, קודק אודיו (Direct `E-AC3/Atmos` מול `[AudioRemux]`), Seeders, וקנס לחבילות דיבוב זר (כמו Rutracker רוסי).
- [subtitles.py](file:///c:/Python/smart-media/subtitles.py) — הורדה אוטומטית של כתוביות `.srt` בעברית מ-OpenSubtitles v3 (ללא צורך במפתח API) + תמיכה ב-OpenSubtitles REST API v1 (`OPENSUBTITLES_API_KEY`), כולל המרה אוטומטית מ-`UTF-8 BOM` / `Windows-1255` ל-UTF-8 נקי ותיעדוף התאמת release/FPS.
- [p2p_engine.py](file:///c:/Python/smart-media/p2p_engine.py) — בקרת TorrServer + טלמטריה חיה (`TelemetrySnapshot` מוכנה לשלב 4 WebSocket/SSE) + **שער Pre-buffer** + **מנוע Fail-Fast (10–12 שניות)** החותך טורנט מת או איטי מתחת ל-65% מה-Bitrate הנדרש ועובר אוטומטית למועמד הבא בדירוג.
- [media_server.py](file:///c:/Python/smart-media/media_server.py) ו-[media_probe.py](file:///c:/Python/smart-media/media_probe.py) — הרחבת שרת ה-HTTP לפרוקסי Byte-Range (`206`) שקוף מול TorrServer עם הזרקת כותרות Samsung `CaptionInfo.sec` + `DLNA.ORG_OP=01`, פרובינג מהיר (`-probesize 2M`) על זרמי HTTP, והעדפת פס-קול אנגלי (`eng`) על פני דיבוב זר.
- [stream_cli.py](file:///c:/Python/smart-media/stream_cli.py) — פקודת CLI מלאה מקצה לקצה + [test_phase3.py](file:///c:/Python/smart-media/tests/test_phase3.py) (סה"כ **36/36 בדיקות** עוברות מקומית ועל ה-NUC).

## 3. תוצאות בדיקות חיות על ה-NUC (`10.0.1.238`) מול ה-Samsung QE65Q80T (`10.0.1.197`)
| בדיקה | תוצאה בפועל | קריטריון שלב 3 | סטטוס |
|---|---|---|---|
| חיפוש וסינון (`Inception` — 500 תוצאות) | נחסמו אוטומטית **243** תוצאות (`AV1` בראש הרשימה עם 299 seeders, `DV-only` 66GB, וטורנטים מתים) | חסימת DV-only ודירוג איכות אמיתי | ✅ עבר |
| Fail-Fast אוטומטי על טורנטים איטיים/מתים (חי!) | ב-`Inception`: מועמד #1 (`2.4 Mbps` מול `24.4 Mbps`) נחתך ב-**`12.2s`**; #2 (ללא מטא-דאטה) נחתך ב-**`10.1s`** → מעבר אוטומטי ל-#3. ב-`Interstellar`: #1 (`1.2 Mbps`) ו-#2 (`2.0 Mbps`) נחתכו ב-**`12.2s`** → מעבר אוטומטי ל-#3 | חיתוך תוך 10–15 שניות ומעבר אוטומטי | ✅ עבר |
| Pre-buffer + ניגון 4K UHD Remux (`77.38 GB`, `Inception`) | מילוי **21.2 MB** ב-RAM תוך **`7.1s`** במהירות **`85.6 Mbps`** → `Direct Play` ב-QE65Q80T (`PLAYING`, `2:28:08`) + כתוביות עברית `143 KB` (`200 OK`) | Pre-buffer מהיר + כתוביות עברית + ניגון יציב | ✅ עבר |
| Pre-buffer + ניגון מהיר (`Interstellar`, `23.91 GB`, `DD+ 5.1 HDR`) | מילוי **17.7 MB** ב-RAM תוך **`7.6s`** במהירות **`40.7 Mbps`** + `ffprobe` והתחלת ניגון ב-**`2.7s`** (סה"כ **`10.3s`** מרגע בחירת הטורנט הבריא) + כתוביות עברית `165 KB` (`200 OK`) | ניגון תוך ~10 שניות + כתוביות עברית | ✅ עבר |
| ניקיון משאבים על ה-NUC | לאחר סיום והסרת הטורנטים: `smart-media-torrserver` צורך **`35.7 MiB` RAM** ו-**`0.22%` CPU**, אפס קבצים על הדיסק | ללא זליגת RAM/דיסק | ✅ עבר |

## 4. נקודות לשיפור והמשך לשלב 4 (ממשק מובייל + eARC)
- **הערה על Seek ארוך ב-P2P Direct Play:** כששולחים קפיצה רחוקה (`+10 דקות`, ל-offset של `1.03 GB`), ה-TV שולחת `Range: bytes=1032010287-` ו-TorrServer מתחיל למשוך חתיכות חדשות מאותו מיקום; כדאי להגדיל את timeout ה-Seek ב-`DLNAClient` ל-20s בשלב 4 ולהציג חיווי "טוען קפיצה..." בממשק הטלפון.
- **מוכנים לשלב 4:** אפליקציית Web למובייל (FastAPI + Frontend רספונסיבי) על ה-NUC עם חיפוש, כרטיסי איכות, טלמטריה חיה ב-SSE/WebSocket (Peers, MB/s מול Bitrate, בר Pre-buffer), שלט Play/Pause/Seek/Stop, וכפתור Soft Reboot לטלוויזיה ל-eARC (`samsungtvws`).
