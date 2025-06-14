import os
import sys
import yaml
import cv2
import face_recognition
import shutil
from pathlib import Path
from typing import List
from tqdm import tqdm
import time

def load_config(config_path='config.yaml'):
    if not os.path.exists(config_path):
        print(f"[ERROR] Config file not found: {config_path}")
        sys.exit(1)
    with open(config_path, 'r') as f:
        return yaml.safe_load(f)

def load_reference_faces(reference_folder: str):
    encodings = []
    for image_file in Path(reference_folder).rglob("*.jpg"):
        image = face_recognition.load_image_file(image_file)
        boxes = face_recognition.face_locations(image)
        if not boxes:
            continue
        encoding = face_recognition.face_encodings(image, boxes)[0]
        encodings.append(encoding)
    if not encodings:
        print("[ERROR] No reference faces found. Check reference folder.")
        sys.exit(1)
    return encodings

def estimate_video_analysis_time(source_folder: str, frame_interval: int):
    total_frames = 0
    for video_path in Path(source_folder).rglob("*.mp4"):
        cap = cv2.VideoCapture(str(video_path))
        total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        total_frames += total // frame_interval
        cap.release()
    est_seconds = total_frames * 0.15  # Approx 0.15s per frame
    return est_seconds

def confirm_or_abort(estimated_seconds):
    minutes = estimated_seconds / 60
    print(f"Estimated video analysis time: {int(minutes)} minutes.")
    answer = input("Continue? [Y/n]: ").strip().lower()
    if answer not in ('y', ''):
        print("Aborted by user.")
        sys.exit(0)

def process_images(config, reference_encodings):
    source = Path(config['image_source_folder'])
    match_folder = Path(config['image_match_output_folder'])
    maybe_folder = Path(config['image_maybe_output_folder'])
    match_folder.mkdir(parents=True, exist_ok=True)
    maybe_folder.mkdir(parents=True, exist_ok=True)

    for image_file in tqdm(source.rglob("*.jpg")):
        image = face_recognition.load_image_file(image_file)
        boxes = face_recognition.face_locations(image)
        encodings = face_recognition.face_encodings(image, boxes)
        if not encodings:
            continue
        matched = False
        for face in encodings:
            distances = face_recognition.face_distance(reference_encodings, face)
            min_dist = min(distances)
            if min_dist < 0.35:
                shutil.copy(image_file, match_folder / image_file.name)
                matched = True
                break
            elif min_dist < 0.6:
                shutil.copy(image_file, maybe_folder / image_file.name)
                matched = True
                break

def process_videos(config, reference_encodings):
    source = Path(config['video_source_folder'])
    output = Path(config['video_match_output_folder'])
    output.mkdir(parents=True, exist_ok=True)
    result_stats = []
    FRAME_INTERVAL = config.get('frame_interval', 30)

    for video_file in tqdm(list(source.rglob("*.mp4"))):
        cap = cv2.VideoCapture(str(video_file))
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        matched_frames = []
        idx = 0

        while True:
            ret, frame = cap.read()
            if not ret:
                break
            if idx % FRAME_INTERVAL == 0:
                rgb = frame[:, :, ::-1]
                boxes = face_recognition.face_locations(rgb)
                encodings = face_recognition.face_encodings(rgb, boxes)
                for face in encodings:
                    distances = face_recognition.face_distance(reference_encodings, face)
                    if len(distances) > 0 and min(distances) < 0.35:
                        matched_frames.append(idx)
                        break
            idx += 1
        cap.release()

        if matched_frames:
            out_path = output / video_file.name
            shutil.copy(video_file, out_path)
            with open(out_path.with_suffix(".txt"), "w") as f:
                f.write("\n".join(map(str, matched_frames)))
            result_stats.append((video_file.name, len(matched_frames)))

    # Sort by number of matched frames (desc)
    result_stats.sort(key=lambda x: -x[1])
    print("\nSorted videos by match frequency:")
    for name, count in result_stats:
        print(f"{name}: {count} matched frames")

def main():
    config_file = sys.argv[1] if len(sys.argv) > 1 else "config.yaml"
    config = load_config(config_file)
    reference_encodings = load_reference_faces(config['reference_folder'])

    est_time = estimate_video_analysis_time(config['video_source_folder'], config.get('frame_interval', 30))
    confirm_or_abort(est_time)

    process_images(config, reference_encodings)
    process_videos(config, reference_encodings)

if __name__ == '__main__':
    main()
