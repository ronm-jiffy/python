import face_recognition
from pathlib import Path
from PIL import Image
import shutil
from tqdm import tqdm

# === CONFIGURATION ===
REFERENCE_FOLDER = Path("reference_faces")
PHOTO_FOLDER = Path("google_drive")  # Top folder with all photos (and subfolders)
OUTPUT_FOLDER = Path("matches")      # Where matches will be saved
TEMP_FOLDER = Path("temp_resized")   # Temporary resized images
MAX_WIDTH = 1024
TOLERANCE = 0.5  # Lower = stricter matching (default 0.6)

# === SETUP ===
OUTPUT_FOLDER.mkdir(exist_ok=True)
TEMP_FOLDER.mkdir(exist_ok=True)

# === STEP 1: Load known face encodings ===
print("Loading reference face encodings...")
known_encodings = []
for file in REFERENCE_FOLDER.glob("*.[jp][pn]g"):
    img = face_recognition.load_image_file(file)
    encs = face_recognition.face_encodings(img)
    if encs:
        known_encodings.append(encs[0])
    else:
        print(f"[!] No face found in reference image: {file}")

print(f"Loaded {len(known_encodings)} reference faces.\n")

# === STEP 2: Scan and process all photos recursively ===
print("Scanning photos...\n")
photo_files = list(PHOTO_FOLDER.rglob("*.[jp][pn]g"))

for img_path in tqdm(photo_files):
    # Resize only if too large
    with Image.open(img_path) as img:
        if img.width > MAX_WIDTH:
            ratio = MAX_WIDTH / img.width
            new_size = (MAX_WIDTH, int(img.height * ratio))
            img_resized = img.resize(new_size, Image.LANCZOS)
            temp_path = TEMP_FOLDER / img_path.name
            img_resized.save(temp_path)
            img_to_check = temp_path
        else:
            img_to_check = img_path

    # Detect faces
    image = face_recognition.load_image_file(img_to_check)
    face_locations = face_recognition.face_locations(image)
    face_encodings = face_recognition.face_encodings(image, face_locations)

    match_found = False
    for face_encoding in face_encodings:
        matches = face_recognition.compare_faces(known_encodings, face_encoding, tolerance=TOLERANCE)
        if any(matches):
            match_found = True
            break

    # Save full-resolution original if match found
    if match_found:
        relative_path = img_path.relative_to(PHOTO_FOLDER)
        save_path = OUTPUT_FOLDER / relative_path
        save_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(img_path, save_path)

# === CLEANUP ===
shutil.rmtree(TEMP_FOLDER)
print("\n✅ Done. Matching photos saved to:", OUTPUT_FOLDER)
