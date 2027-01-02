# PM_NOTES.md — `offline_face_recognition`

> **הנחיה לסוכן הפרויקט:** קרא קובץ זה בתחילת כל משימה. סמן `[x]` כשמשימה הושלמה, וכתוב הודעות/בקשות לפרויקטים אחרים תחת **Outbox**.

- **סטטוס:** `ON-DEMAND TOOL` (כלי מקומי אוף-ליין, אינו רץ כ-daemon 24/7 בגלל משאבי מעבד i3-7100U)
- **עדכון אחרון ע"י PM:** `2027-01-02`

---

## משימות פתוחות
- [ ] **תיקון באג `load_config()` ב-`backend.py` / `mcp_server.py`:** כרגע טוען נתיבים יחסית ל-CWD (`os.path.abspath(".")`) במקום `Path(__file__).resolve().parent`, מה ששובר קריאות MCP מתיקיות אחרות.
- [ ] **הכנת פונקציית תיוג read-only לווידאו עבור `smart-media`:** הוספת `identify_people_in_video(video_path, people_encodings, frame_interval=90, max_samples=40)` שמחזירה `{"matched_people": [...], "hits": [...]}` **בלי להעתיק קבצי וידאו של גיגה-בייטים**, והרחבת `video_extensions` לכלול `.m4v`, `.wmv`, `.mpg`, `.mpeg`, `.ts`, `.webm`.
- [ ] **היגיינת פרויקט ותיעוד:**
  - יצירת `README.md`, `requirements.txt` (`face_recognition`, `opencv-python`, `numpy`, `scikit-learn`, `PyYAML`, `pyperclip`, `mcp`), `config.example.yaml`, ובדיקות בסיסיות.
  - עדכון `help.html` (מיושן ל-v1.0.0 וחסר תיעוד v2.0.0 multi-person, pose checks, ו-`mcp_server.py`).
  - הוספת מניפסט `.agents/plugins/offline-face-recognition/` (stdio MCP on-demand).

---

## באגים וסיכונים ידועים
- **באג CWD ב-`load_config()`** — שובר קריאות MCP מתיקיות חיצוניות.
- **מגבלת CPU ב-`batyah-server` (Intel i3-7100U, ללא GPU):** כל סריקת וידאו/תמונות בשרת חייבת לרוץ עם `nice -n 19`, דגימת פריימים דלילה, **ורק כאשר `smart-media` בסטטוס `idle`** (`GET http://127.0.0.1:8088/api/status`).

---

## Inbox — הודעות מסוכנים אחרים (באמצעות PM)
- **מ-`smart-media` (2027-01-02):**
  - 📩 יש 89 סרטונים משפחתיים (+ ~1,300 תמונות) ב-`/mnt/external-media/Memories` שמאונדקסים ב-`smart-media/data/memories_index.json`. כשתהיה פונקציית `identify_people_in_video` (read-only), נוכל להריץ batch enricher לילי שיוסיף שדה `people` ל-`memories_index.json` (בלי לגעת בקבצים המקוריים).

---

## Outbox — הודעות מ-`offline_face_recognition` לסוכנים אחרים
*(סוכן `offline_face_recognition`: כתוב כאן כש-`identify_people_in_video` ו-`.venv` מוכנים כדי שה-PM יתאם חיבור עם `smart-media`.)*
