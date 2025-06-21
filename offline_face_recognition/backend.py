import os
import sys
import cv2
import face_recognition
import shutil
from pathlib import Path
from typing import Callable
from tqdm import tqdm
import time
import numpy as np
from sklearn.metrics.pairwise import cosine_distances

MAX_DIMENSION = 2000       # pixels;  maximum image size - to improve speed
PER_FRAME_ESTIMATION = 2.5 # seconds; process estimation per image (max dimension 2000)
MATCH_THR_DEFAULT = 0.35
MAYBE_THR_DEFAULT = 0.5

video_extensions = ('.mp4', '.avi', '.mov', '.mkv')
image_extensions = ('.jpg', '.jpeg', '.png', '.bmp', '.tiff')

def load_config(config_path='config.yaml'):
    """
    Get the absolute path to a resource, works for development and for PyInstaller.
    """
    if hasattr(sys, '_MEIPASS'):
        # If running as a bundled executable
        return os.path.join(sys._MEIPASS, config_path)
    # If running as a normal Python script
    return os.path.join(os.path.abspath("."), config_path)

def score_diversity_from_top(scored_faces, top_n, diversity_threshold):

    encodings = [x['encoding'] for x in scored_faces]
    dist_matrix = cosine_distances(encodings)  # shape: (N, N)

    # add diversity field to scored_faces
    for d in scored_faces: d['diversity'] = 0


    for i in range(len(encodings)):
        if i < top_n:
            # These are already selected as top-quality
            scored_faces[i]['diversity']=float('inf')  # So they always appear first
        else:
            # Compute mean distance to top-N encodings
            score = np.mean([dist_matrix[i][j] for j in range(top_n)])
            scored_faces[i]['diversity']=score
    sorted_by_div = sorted(scored_faces, key=lambda x: x['diversity'], reverse=True)
    return [face for face in sorted_by_div if face['diversity'] > diversity_threshold]

def load_reference_faces(reference_folder: str, log_callback=None, top_n=5):
    # Thresholds
    MIN_FACE_SIZE = 10000
    MIN_SHARPNESS_SCORE = 50
    MIN_BRIGHTNESS = 80
    MAX_BRIGHTNESS = 180
    DIVERSITY_THRESHOLD = 0.04

    face_info = []  # Will hold tuples: (score, image_path, encoding)
    face_sizes = []    # face size reserved for normalized score
    image_paths = [p for p in Path(reference_folder).rglob("*") if p.suffix.lower() in image_extensions]

    if not image_paths:
        if log_callback:
            log_callback(f"[ERR] No reference images found in {reference_folder}")
        return []

    if log_callback:
        log_callback(f"[INFO] Analyzing {len(image_paths)} reference image(s)...")

    for image_file in image_paths:
        image_name = image_file.name
        image = face_recognition.load_image_file(image_file)
        boxes = face_recognition.face_locations(image)

        if len(boxes) != 1:
            if log_callback:
                log_callback(f"[NOTICE] Skipping {image_name} — found {len(boxes)} faces")
            continue

        top, right, bottom, left = boxes[0]
        face_size = (bottom - top) * (right - left)
        face_region = image[top:bottom, left:right]

        # filer small faces
        if face_size < MIN_FACE_SIZE:
            if log_callback:
                log_callback(f"[NOTICE] Skipping {image_file.name} face too small ({face_size})  [<{MIN_FACE_SIZE}]")
            continue

        # Save face size for later normalization
        face_sizes.append(face_size)

        # Brightness
        gray = cv2.cvtColor(image, cv2.COLOR_RGB2GRAY)
        mean_intensity = gray.mean()
        if mean_intensity < MIN_BRIGHTNESS or mean_intensity > MAX_BRIGHTNESS:
            if log_callback:
                log_callback(f"[NOTICE] Skipping {image_name} — brightness {mean_intensity:.1f} out of range [{MIN_BRIGHTNESS},{MAX_BRIGHTNESS}]")
            continue

        # Sharpness
        gray_face = cv2.cvtColor(face_region, cv2.COLOR_RGB2GRAY)
        sharpness = cv2.Laplacian(gray_face, cv2.CV_64F).var()
        if sharpness < MIN_SHARPNESS_SCORE:
            if log_callback:
                log_callback(f"[NOTICE] Skipping {image_name} — too blurry (sharpness={sharpness:.1f})  [<{MIN_SHARPNESS_SCORE}]")
            continue

        # Temporarily store to score later
        encoding = face_recognition.face_encodings(image, known_face_locations=[boxes[0]])
        if not encoding:
            if log_callback:
                log_callback(f"[NOTICE] Skipping {image_name} — encoding failed")
            continue
        face_info.append((image_file, encoding[0], face_size, sharpness))

    if not face_info:
        if log_callback:
            log_callback("[ERROR] No valid reference faces found — processing cannot continue")
        return []

    # Normalize face sizes and compute final scores
    max_face_size = max(face_sizes) or 1.0
    scored_faces = []

    for image_file, encoding, face_size, sharpness in face_info:
        face_size_norm = face_size / max_face_size
        score = sharpness + (face_size_norm * sharpness)  # Boost large sharp faces
        scored_faces.append({'score': score, 'image_file': image_file, 'encoding':encoding})

    # Sort by score descending
    sorted_faces = sorted(scored_faces, key=lambda x: x['score'], reverse=True)

    # select best top_n faces
    top_faces = score_diversity_from_top(sorted_faces,top_n=top_n,diversity_threshold=DIVERSITY_THRESHOLD)


    if log_callback:
        log_callback(f"[INFO] Selected top {len(top_faces)} reference face(s) for use:")
        for face in top_faces:
            if face['diversity'] == float('inf'):
                face['diversity'] = 0
            log_callback(f" - {face['image_file'].name}  (score={face['score']:.2f},  diversity={face['diversity']:.3f})")
        skipped = len(image_paths) - len(top_faces)
        log_callback(f"[INFO] {skipped} reference image(s) skipped due to quality and diversity checks.")

    # Return only encodings
    return [face['encoding'] for face in top_faces]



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

def resize_image(image_large, max_dim=MAX_DIMENSION):
    h, w = image_large.shape[:2]
    scale = min(MAX_DIMENSION / h, MAX_DIMENSION / w, 1.0)
    image = cv2.resize(image_large, (0, 0), fx=scale, fy=scale)
    return image

def process_images(config, reference_encodings, log_callback=None, progress_callback=None):
    source = Path(config['input_folder'])
    match_folder = Path(config['match_folder'])
    maybe_folder = Path(config['maybe_folder'])
    match_folder.mkdir(parents=True, exist_ok=True)
    maybe_folder.mkdir(parents=True, exist_ok=True)
    image_files = [p for p in Path(config['input_folder']).rglob("*") if p.suffix.lower() in image_extensions]

    for image_file in tqdm(image_files, desc="Processing data", file=sys.stderr):
        t0=time.time()
        large_image = face_recognition.load_image_file(image_file)
        image = resize_image(large_image)
        boxes = face_recognition.face_locations(image)
        encodings = face_recognition.face_encodings(image, boxes)
        if not encodings:
            continue
        min_dist=float('inf')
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
            log_callback(msg=f"[NOTICE] Scanned image: {image_file.name}: distance={min_dist:.3f}  took: {time.time() - t0:.1f}")
            progress_callback()



def process_videos(config, reference_encodings, log_callback=None, progress_callback=None):
    source_folder = Path(config['input_folder'])
    output = Path(config['video_match_folder'])
    output.mkdir(parents=True, exist_ok=True)
    result_stats = []
    frame_interval = int(config.get('frame_interval', 30))
    video_paths = [p for p in Path(source_folder).rglob("*") if p.suffix.lower() in video_extensions]
    for video_file in tqdm(video_paths, desc="Processing data", file=sys.stderr):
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
            if idx % frame_interval == 0:
                rgb_large = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB).copy()
                rgb = resize_image(rgb_large)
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
            log_callback(f"[NOTICE] Processed video: {video_file.name} total frames={total_frames}  took: {time.time()-t0:.1f}")

        if matched_frames:
            newname = f"{video_file.stem}_{len(matched_frames)}{video_file.suffix}"
            out_path = output / newname
            shutil.copy(video_file, out_path)

def main():
    config_file = sys.argv[1] if len(sys.argv) > 1 else "config.yaml"
    config = load_config(config_file)
    reference_encodings = load_reference_faces(config['reference_folder'],log_callback=print,top_n=5)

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

def main_with_progress(config, progress_callback: Callable = None, total_steps=None, reference_encodings=None):
    def wrapped_callback(msg=None, percent=None):
        if progress_callback:
            progress_callback(msg=msg, percent=percent)

    def increment_progress():
        nonlocal current_step
        current_step += 1
        if progress_callback:
            progress_callback(percent=int((current_step / total_steps) * 100))

    start = time.time()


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
