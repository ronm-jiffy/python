import os
import shutil
from pathlib import Path

# Ask user to input the root folder path
root_dir = Path(r'C:\Python\offline_face_recognition\matches').resolve()

# Supported image extensions
image_exts = {'.jpg', '.jpeg', '.png', '.bmp', '.gif', '.webp', '.heic'}

# Generate unique filename if a conflict exists
def get_unique_name(dest_dir, filename):
    counter = 1
    base, ext = os.path.splitext(filename)
    new_name = filename
    while (dest_dir / new_name).exists():
        new_name = f"{counter}_{base}{ext}"
        counter += 1
    return new_name

# Traverse all subfolders (excluding the root itself)
for subdir, _, files in os.walk(root_dir):
    if Path(subdir).resolve() == root_dir:
        continue

    for file in files:
        if Path(file).suffix.lower() in image_exts:
            src_path = Path(subdir) / file
            unique_name = get_unique_name(root_dir, file)
            dest_path = root_dir / unique_name

            print(f"Moving: {src_path} -> {dest_path}")
            shutil.move(str(src_path), dest_path)

print("✅ Done: All images have been moved to the root folder.")
