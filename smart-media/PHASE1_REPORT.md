# דוח ממצאים — סיום שלב 1 (POC Direct Play + כתוביות עברית)

**תאריך:** 2026-12-27  
**החלטת Go / No-Go:** ✅ **GO — ממשיכים בארכיטקטורת DLNA Direct Play נקייה (ללא צורך ב-Jellyfin / Sideload)**

## 1. סביבה שנבדקה
- **טלוויזיה:** Samsung `[TV] TV Samsung Q80` (`QE65Q80TATXSQ`, Tizen, `3840x2160`, `wired`, `he_IL`)
  - IP: `10.0.1.197` | MAC: `4C-C9-5E-F6-B6-C1`
  - UPnP DMR: `http://10.0.1.197:9197/dmr`
  - AVTransport controlURL: `http://10.0.1.197:9197/upnp/control/AVTransport1`
- **סאונדבר שזוהה ברשת:** Sennheiser `AMBEO Soundbar Plus` (`SB02M`, `10.0.1.221:16500`)
- **שרת NUC:** `batyah-server` (`10.0.1.238`, MAC `F4-4D-30-6B-37-26`) — עונה ל-ping (`3–8ms`, `0% loss`)
- **תחנת הבדיקה (שלב 1):** `10.0.1.96` (Windows, Python stdlib ללא תלויות חיצוניות)

## 2. תוצאות בדיקות שלב 0/1
| רכיב | סטטוס | ממצאים |
|---|---|---|
| Wake-on-LAN | ✅ עבר | Magic packet ל-`4C-C9-5E-F6-B6-C1` העיר את הטלוויזיה מכבוי מלא תוך שניות |
| Samsung REST API (`:8001/api/v2/`) | ✅ עבר | אימות דגם `QE65Q80TATXSQ`, חיבור קווי, `TokenAuthSupport=true` |
| SSDP Multicast (דרך הסוויץ') | ✅ עבר | Multicast `239.255.255.250:1900` עובר תקין דרך הסוויץ' — אין חסימת IGMP Snooping |
| Ping לטלוויזיה | ✅ עבר | `0% loss`, ממוצע `4ms` (בבדיקה מ-Wi-Fi; יש למדוד גם קווית מה-NUC) |
| DLNA Direct Play (`SetAVTransportURI` + `Play`) | ✅ עבר | מעבר נקי `TRANSITIONING` → `PLAYING` → `STOPPED`, אפס המרת וידאו |
| HTTP Byte-Range (`206 Partial Content`) | ✅ עבר | הטלוויזיה משכה `Range: bytes=0-`, `bytes=778382-`, `bytes=773292-` והשרת החזיר `206` |
| כתוביות `.srt` בעברית | ✅ עבר מעולה | הטלוויזיה משכה `GET /subtitle/test_he.srt` (`200 OK`); עברית, פיסוק (`?`, `!`, `.`), מספרים, שילוב אנגלית ושורה שנייה הוצגו **תקין לחלוטין** |
| בדיקות יחידה ואינטגרציה (`unittest`) | ✅ 14/14 | כל הבדיקות ב-`tests/test_phase1.py` עברו |

## 3. תובנות טכניות שנתגלו ותוקנו מול Tizen 5.5
1. **חובת `HTTP/1.1`:** `http.server` ב-Python מחזיר `HTTP/1.0` כברירת מחדל; הגדרת `protocol_version = "HTTP/1.1"` + `Connection: close` נדרשת לנגן Tizen.
2. **רצף `Stop` → `SetAVTransportURI` → השהיה (`1s`) → `Play`:** הטלוויזיה שולחת `HEAD`/`GET` מקדים מיד אחרי `SetAVTransportURI`; השהיה קצרה לפני `Play` מונעת תקיעה במצב `TRANSITIONING`.
3. **כותרת ומטא-דאטה של כתוביות סמסונג:** שימוש במרחב השמות המדויק `xmlns:sec="http://www.sec.co.kr/dlna"` + `sec:CaptionInfoEx` + החזרת `CaptionInfo.sec` ב-HTTP Response (בתגובה ל-`getCaptionInfo.sec: 1`) גרם לטלוויזיה למשוך ולהציג את ה-`.srt` אוטומטית.
4. **אישור חיבור חד-פעמי:** בפעם הראשונה שמכשיר/IP חדש משדר לטלוויזיה, Tizen מקפיצה בקשת אישור על המסך (בייצור מה-NUC זה יאושר פעם אחת בלבד).

## 4. מה שעדיין כדאי לאמת על ה-NUC (`10.0.1.238`)
- בדיקת כבל LAN מה-NUC (`ethtool`: `1000Mb/s Full Duplex`, `0` שגיאות CRC/Drop) ו-ping קווי לטלוויזיה (`< 2ms`).
- בנצ'מרק `ffmpeg` על ה-NUC ל-Audio-Only Remux (`-c:v copy -c:a eac3 -b:a 640k`) כדי לוודא CPU `< 15%` ומהירות `>= 5x`.
- בדיקת קובץ 4K HDR10 `.mkv` אמיתי (והגשתו מה-NUC) וכן בדיקת `samsungtvws` (פורט `8002`) לצורך Soft Reboot ל-eARC.
