import face_recognition
import os
import shutil
import numpy as np
from pathlib import Path
from PIL import Image

# --- CONFIGURATION ---
INPUT_FOLDER = r'C:\Python\offline_face_recognition\google_drive'
OUTPUT_MATCHES_FOLDER = r'C:\Python\offline_face_recognition\matches_0.35'
OUTPUT_MAYBE_FOLDER = r'C:\Python\offline_face_recognition\matches_0.35_0.6'
TRAINING_IMAGES_FOLDER = r"C:\Python\offline_face_recognition\reference_faces"

# Thresholds
STRICT_THRESHOLD = 0.35
MAYBE_THR_DEFAULT = 0.6

# Create output folders
os.makedirs(OUTPUT_MATCHES_FOLDER, exist_ok=True)
os.makedirs(OUTPUT_MAYBE_FOLDER, exist_ok=True)

# --- STEP 1: Load known face encodings ---
known_encodings = []
for file in Path(TRAINING_IMAGES_FOLDER).glob("*.*"):
    image = face_recognition.load_image_file(file)
    encodings = face_recognition.face_encodings(image)
    if encodings:
        known_encodings.append(encodings[0])

print(f"Loaded {len(known_encodings)} training encodings.")

# --- STEP 2: Scan input images ---
for path in Path(INPUT_FOLDER).rglob("*.*"):
    if not path.suffix.lower() in ['.jpg', '.jpeg', '.png', '.bmp']:
        continue

    image = face_recognition.load_image_file(path)
    face_locations = face_recognition.face_locations(image)
    face_encodings = face_recognition.face_encodings(image, face_locations)

    best_distance = None

    for face_encoding in face_encodings:
        distances = face_recognition.face_distance(known_encodings, face_encoding)
        if len(distances) == 0:
            continue

        current_best = np.min(distances)
        if best_distance is None or current_best < best_distance:
            best_distance = current_best

    if best_distance is not None:
        if best_distance < STRICT_THRESHOLD:
            print(f"[MATCH] {path} - {best_distance:.3f}")
            shutil.copy2(path, os.path.join(OUTPUT_MATCHES_FOLDER, path.name))
        elif best_distance < MAYBE_THR_DEFAULT:
            print(f"[MAYBE] {path} - {best_distance:.3f}")
            shutil.copy2(path, os.path.join(OUTPUT_MAYBE_FOLDER, path.name))
