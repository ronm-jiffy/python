# דוח ממצאים — סיום שלב 2 (פרוקסי אודיו חכם: Audio-Only Remux + Seeking)

**תאריך:** 2026-12-27  
**החלטת Go / No-Go:** ✅ **GO מלא — `TimeSeekRange` MPEG-TS Audio-Only Remux עובד טבעית על Samsung QE65Q80T עם Seek מיידי וכתוביות בעברית**

## 1. מה נבנה בשלב 2
- [media_probe.py](file:///c:/Python/smart-media/media_probe.py) — שכבת `ffprobe` לזיהוי קודק וידאו/אודיו והחלטת ניגון אוטומטית:
  - `EAC3` / `AC3` / `AAC` / `MP3` → **Passthrough ישיר** (אפס FFmpeg).
  - `DTS` / `TrueHD` / `MLP` / `PCM` / `FLAC` → **Audio-Only Remux** (`-c:v copy -c:a eac3 -b:a 640k -ac 6`, ללא שום המרת וידאו).
  - התראת Dolby Vision ללא שכבת HDR10 (`dolby_vision_warning`).
- [audio_proxy.py](file:///c:/Python/smart-media/audio_proxy.py) — מנוע Remux עם שתי אפשרויות (`timeseek_ts` ו-`hls`) ופרסור/פורמט של `TimeSeekRange.dlna.org` (`npt=...`).
- [dlna_client.py](file:///c:/Python/smart-media/dlna_client.py) — הוספת `Seek(REL_TIME)` ותמיכה ב-`duration` ו-`DLNA.ORG_OP=10` (Time-based seeking) במטא-דאטה `DIDL-Lite`.
- [media_server.py](file:///c:/Python/smart-media/media_server.py) — נתיב `/stream/<name>.ts` (Audio-Only Remux חי לפי `TimeSeekRange.dlna.org` + ניקוי אוטומטי של תהליכי FFmpeg) ונתיב `/hls/` כגיבוי.
- [test_phase2.py](file:///c:/Python/smart-media/tests/test_phase2.py) — סט בדיקות יחידה ואינטגרציה (סה"כ 22/22 בדיקות עוברות מקומית ועל ה-NUC).

## 2. תוצאות בדיקה חיה (NUC `10.0.1.238` → Samsung QE65Q80T `10.0.1.197`)
- **קובץ בדיקה:** `test_4k_dts51.mkv` (60 שניות, `3840x2160` 4K H.264, **`DTS 5.1 1509kbps`**, `168 MB`) + כתוביות [phase2_dts_he.srt](file:///c:/Python/smart-media/samples/phase2_dts_he.srt).
- **זיהוי אוטומטי (`ffprobe`):**
  - `[PROBE] duration=60.0s | video=h264 3840x2160 | audio=[#1:dts(6ch)]`
  - `[DECISION] mode=audio_remux | remuxing audio only to E-AC3 (640k, 6ch) with -c:v copy`
- **ניגון והעברת כתוביות:**
  - הטלוויזיה משכה `GET /subtitle/phase2_dts_he.srt` (`200 OK`) — כתוביות `.srt` בעברית נתמכות גם במצב Audio-Only Remux!
  - הטלוויזיה דיווחה `TrackDuration: 0:01:00` והתחילה לנגן מיידית (`PLAYING`: `0:00:01.594` → `0:00:03.606`).
- **בדיקת Seeking (`DLNA Seek(REL_TIME -> 0:00:30)`):**
  - הטלוויזיה קיבלה את פקודת ה-Seek ושלחה מיידית: `GET /stream/test_4k_dts51.ts` עם כותרת **`TimeSeekRange.dlna.org: npt=30-`**.
  - השרת הפעיל FFmpeg מ-`-ss 30.000` עם `-output_ts_offset 30.000`, והניגון המשיך חלק מ-**`0:00:30.257`** עד **`0:00:58.447` → `STOPPED` (`CurrentTransportStatus: OK`)** ללא שום שגיאה!
- **תובנה קריטית שתוקנה (`Transfer-Encoding: chunked`):**
  - ללא `Transfer-Encoding: chunked` וחתימת סיום `0\r\n\r\n`, נגן ה-`HTTP/1.1` של Tizen פירש את סגירת חיבור ה-TCP בסוף הזרם כניתוק רשת (`ERROR_OCCURRED` / "בדוק חיבור רשת" בשנייה `0:00:52`). הוספת `Transfer-Encoding: chunked` פתרה את התקלה לחלוטין!
- **ניקיון משאבים:** 0 תהליכי `ffmpeg` זומביים נשארו לאחר סיום הניגון.

## 3. למה `TimeSeekRange` MPEG-TS עדיף על HLS ב-DLNA עבור Tizen 5.5
- התחלה מיידית (`< 0.5s`) בלי לחכות לפילוח דיסק ובלי קבצים זמניים.
- תמיכה מלאה ב-`CaptionInfo.sec` (כתוביות עברית `.srt`) ובפס זמן מדויק (`TrackDuration`) + קפיצה מדויקת (`TimeSeekRange.dlna.org: npt=XX-`).
- `HLSRemuxSession` נשאר בקוד כגיבוי מוכן אם אי פעם נידרש לו.
