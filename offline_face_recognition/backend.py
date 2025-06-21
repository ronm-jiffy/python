import os
import sys
import yaml
import cv2
import face_recognition
import shutil
from pathlib import Path
from typing import List, Callable
from tqdm import tqdm
import time

MAX_DIMENSION = 2000       # pixels;  maximum image size - to improve speed
PER_FRAME_ESTIMATION = 2.5 # seconds; process estimation per image (max dimension 2000)
MATCH_THR_DEFAULT = 0.35
MAYBE_THR_DEFAULT = 0.5





video_extensions = ('.mp4', '.avi', '.mov', '.mkv')
image_extensions = ('.jpg', '.jpeg', '.png', '.bmp', '.tiff')



def load_config(config_path='config.yaml'):
    if not os.path.exists(config_path):
        print(f"[ERROR] Config file not found: {config_path}")
        sys.exit(1)
    with open(config_path, 'r', encoding='utf-8') as f:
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

def estimate_image_analysis_time(source_folder: str):
    image_files = [p for p in Path(source_folder).rglob("*") if p.suffix.lower() in image_extensions]
    estimated_per_image = PER_FRAME_ESTIMATION
    images_estimate = float(len(image_files)) * estimated_per_image
    print(f"[INFO] Found {len(image_files)} images to analyze, ~{images_estimate}")
    return images_estimate, len(image_files)

def estimate_video_analysis_time(source_folder: str, frame_interval: int):
    total_frames_to_check = 0
    video_paths = [p for p in Path(source_folder).rglob("*") if p.suffix.lower() in video_extensions]
    print(f"[INFO] Found {len(video_paths)} video files to scan...")

    for video_path in video_paths:
        try:
            cap = cv2.VideoCapture(str(video_path))
            if not cap.isOpened():
                print(f"[WARNING] Could not open video: {video_path}")
                continue

            frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            cap.release()
            est_frames = int(frame_count // frame_interval)

            print(f"[DEBUG] {video_path.name}: {frame_count} frames, ~{est_frames} to analyze")
            total_frames_to_check += est_frames
        except Exception as e:
            print(f"[ERROR] While analyzing {video_path}: {e}")

    est_seconds = total_frames_to_check * 0.4
    print(f"[INFO] Estimated {total_frames_to_check} frames to analyze, ~{int(est_seconds)} seconds")
    return est_seconds, total_frames_to_check

def confirm_or_abort(estimated_seconds):
    minutes = estimated_seconds / 60
    print(f"Estimated total analysis time: {int(minutes)} minutes.")
    answer = input("Continue? [Y/n]: ").strip().lower()
    if answer not in ('y', ''):
        print("Aborted by user.")
        sys.exit(0)

def process_images(config, reference_encodings, log_callback=None, progress_callback=None):
    source = Path(config['input_folder'])
    match_folder = Path(config['match_folder'])
    maybe_folder = Path(config['maybe_folder'])
    match_folder.mkdir(parents=True, exist_ok=True)
    maybe_folder.mkdir(parents=True, exist_ok=True)
    image_files = [p for p in Path(config['input_folder']).rglob("*") if p.suffix.lower() in image_extensions]

    for image_file in tqdm(image_files):
        t0=time.time()

        image_large = face_recognition.load_image_file(image_file)
        h, w = image_large.shape[:2]
        scale = min(MAX_DIMENSION / h, MAX_DIMENSION / w, 1.0)
        image = cv2.resize(image_large, (0, 0), fx=scale, fy=scale)

        boxes = face_recognition.face_locations(image)
        encodings = face_recognition.face_encodings(image, boxes)
        if not encodings:
            continue
        for face in encodings:
            distances = face_recognition.face_distance(reference_encodings, face)
            min_dist = min(distances)
            match_threshold = float(config.get('match_threshold', MATCH_THR_DEFAULT))
            maybe_threshold = float(config.get('maybe_threshold', MAYBE_THR_DEFAULT))
            new_name = f"{image_file.stem}_d{min_dist:.3f}{image_file.suffix}"
            if min_dist < match_threshold:
                shutil.copy(image_file, match_folder / new_name)
                break
            elif min_dist < maybe_threshold:
                shutil.copy(image_file, maybe_folder / new_name)
                break
        if progress_callback:
            log_callback(msg=f"Scanned image: {image_file.name}: distance={min_dist:.3f}  took: {time.time() - t0:.1f}")
            progress_callback()



def process_videos(config, reference_encodings, log_callback=None, progress_callback=None):
    source_folder = Path(config['input_folder'])
    output = Path(config['video_match_folder'])
    output.mkdir(parents=True, exist_ok=True)
    result_stats = []
    FRAME_INTERVAL = int(config.get('frame_interval', 30))
    video_paths = [p for p in Path(source_folder).rglob("*") if p.suffix.lower() in video_extensions]
    for video_file in tqdm(video_paths):
        t0=time.time()
        cap = cv2.VideoCapture(str(video_file))
        total_frames = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
        matched_frames = []
        idx = 0
        match_threshold = float(config.get('match_threshold', MATCH_THR_DEFAULT))

        while True:
            ret, frame = cap.read()
            if not ret:
                break
            if idx % FRAME_INTERVAL == 0:
                rgb = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB).copy()
                boxes = face_recognition.face_locations(rgb)
                encodings = face_recognition.face_encodings(rgb, boxes)
                for face in encodings:
                    distances = face_recognition.face_distance(reference_encodings, face)
                    if len(distances) > 0 and min(distances) < match_threshold:
                        matched_frames.append(idx)
                        break
                if progress_callback:
                    progress_callback()
            idx += 1

        cap.release()
        if log_callback:
            log_callback(f"Processed video: {video_file.name} total frames={total_frames}  took: {time.time()-t0:.1f}")

        if matched_frames:
            out_path = output / video_file.name
            shutil.copy(video_file, out_path)
            with open(out_path.with_suffix(".txt"), "w") as f:
                f.write("\n".join(map(str, matched_frames)))
            result_stats.append((video_file.name, len(matched_frames)))

    result_stats.sort(key=lambda x: -x[1])
    print("\nSorted videos by match frequency:")
    for name, count in result_stats:
        print(f"{name}: {count} matched frames")

def main():
    config_file = sys.argv[1] if len(sys.argv) > 1 else "config.yaml"
    config = load_config(config_file)
    reference_encodings = load_reference_faces(config['reference_folder'])

    image_time, imageslen = estimate_image_analysis_time(config['input_folder'])
    video_time, frameslen = estimate_video_analysis_time(config['input_folder'], int(config.get('frame_interval', 30)))
    total_est = image_time + video_time

    print(f"\n[SUMMARY] Estimated time:")
    print(f" - Images: ~{int(image_time)} seconds")
    print(f" - Videos: ~{int(video_time)} seconds")
    print(f" - TOTAL: ~{int(total_est)} seconds\n")

    confirm_or_abort(total_est)

    process_images(config, reference_encodings)
    process_videos(config, reference_encodings)

def main_with_progress(config, progress_callback: Callable = None, total_steps=None):
    def wrapped_callback(msg=None, percent=None):
        if progress_callback:
            progress_callback(msg=msg, percent=percent)

    def increment_progress():
        nonlocal current_step
        current_step += 1
        if progress_callback:
            progress_callback(percent=int((current_step / total_steps) * 100))

    start = time.time()
    wrapped_callback(msg=f"Loading Reference faces...")
    reference_encodings = load_reference_faces(config['reference_folder'])

    # Count total image files
    current_step = 0
    wrapped_callback(msg=f"Processing Images...")
    process_images(
        config,
        reference_encodings,
        log_callback=wrapped_callback,
        progress_callback=increment_progress
    )
    wrapped_callback(msg=f"Processing Videos...")
    process_videos(
        config,
        reference_encodings,
        log_callback=wrapped_callback,
        progress_callback=increment_progress
    )

    wrapped_callback(msg=f"Processing completed in {time.time() - start:.1f} seconds", percent=100)



if __name__ == '__main__':
    main()
