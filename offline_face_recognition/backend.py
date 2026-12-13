import os
import sys
import cv2
import face_recognition
import shutil
from pathlib import Path
from typing import Callable
from tqdm import tqdm  # Keep tqdm as per user's provided code
import time
import numpy as np
from sklearn.metrics.pairwise import cosine_distances

MAX_DIMENSION = 2000  # pixels;  maximum image size - to improve speed
PER_FRAME_ESTIMATION = 2.5  # seconds; process estimation per image (max dimension 2000)
PER_REF_IMAGE_ESTIMATION = 0.5  # seconds; process estimation per reference image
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
            scored_faces[i]['diversity'] = float('inf')  # So they always appear first
        else:
            # Compute mean distance to top-N encodings
            score = np.mean([dist_matrix[i][j] for j in range(top_n)])
            scored_faces[i]['diversity'] = score
    sorted_by_div = sorted(scored_faces, key=lambda x: x['diversity'], reverse=True)
    return [face for face in sorted_by_div if face['diversity'] > diversity_threshold]


# Modified load_reference_faces to handle its own 0-100% progress relative to its phase
def load_reference_faces(reference_folder: str, log_callback=None, progress_callback: Callable = None,
                         current_global_step_offset=0, total_global_steps=1, top_n=5):
    # Thresholds
    MIN_FACE_SIZE = 10000
    MIN_SHARPNESS_SCORE = 50
    MIN_BRIGHTNESS = 80
    MAX_BRIGHTNESS = 180
    DIVERSITY_THRESHOLD = 0.04

    face_info = []  # Will hold tuples: (score, image_path, encoding)
    face_sizes = []  # face size reserved for normalized score
    image_paths = [p for p in Path(reference_folder).rglob("*") if p.suffix.lower() in image_extensions]

    total_ref_images_in_folder = len(image_paths)
    current_ref_step_local = 0

    if not image_paths:
        if log_callback:
            log_callback(f"[ERR] No reference images found in {reference_folder}")
        # Ensure global progress is updated for this phase even if no images
        if progress_callback:
            progress_callback(
                int(((current_global_step_offset + total_ref_images_in_folder) / total_global_steps) * 100))
        return [], current_global_step_offset + total_ref_images_in_folder  # Return empty list and updated offset

    if log_callback:
        log_callback(f"[INFO] Analyzing {total_ref_images_in_folder} reference image(s)...")

    for i, image_file in enumerate(image_paths):
        image_name = image_file.name
        image = face_recognition.load_image_file(image_file)
        boxes = face_recognition.face_locations(image)

        # Increment local step and update global progress
        current_ref_step_local += 1
        if progress_callback:
            global_percent = int(((current_global_step_offset + current_ref_step_local) / total_global_steps) * 100)
            progress_callback(global_percent)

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
                log_callback(
                    f"[NOTICE] Skipping {image_name} — brightness {mean_intensity:.1f} out of range [{MIN_BRIGHTNESS},{MAX_BRIGHTNESS}]")
            continue

        # Sharpness
        gray_face = cv2.cvtColor(face_region, cv2.COLOR_RGB2GRAY)
        sharpness = cv2.Laplacian(gray_face, cv2.CV_64F).var()
        if sharpness < MIN_SHARPNESS_SCORE:
            if log_callback:
                log_callback(
                    f"[NOTICE] Skipping {image_name} — too blurry (sharpness={sharpness:.1f})  [<{MIN_SHARPNESS_SCORE}]")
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
        return [], current_global_step_offset + total_ref_images_in_folder  # Return empty list and updated offset

    # Normalize face sizes and compute final scores
    max_face_size = max(face_sizes) or 1.0
    scored_faces = []

    for image_file, encoding, face_size, sharpness in face_info:
        face_size_norm = face_size / max_face_size
        score = sharpness + (face_size_norm * sharpness)  # Boost large sharp faces
        scored_faces.append({'score': score, 'image_file': image_file, 'encoding': encoding})

    # Sort by score descending
    sorted_faces = sorted(scored_faces, key=lambda x: x['score'], reverse=True)

    # select best top_n faces
    top_faces = score_diversity_from_top(sorted_faces, top_n=top_n, diversity_threshold=DIVERSITY_THRESHOLD)

    if log_callback:
        log_callback(f"[INFO] Selected top {len(top_faces)} reference face(s) for use:")
        for face in top_faces:
            if face['diversity'] == float('inf'):
                face['diversity'] = 0
            log_callback(
                f" - {face['image_file'].name}  (score={face['score']:.2f},  diversity={face['diversity']:.3f})")
        skipped = total_ref_images_in_folder - len(top_faces)
        log_callback(f"[INFO] {skipped} reference image(s) skipped due to quality and diversity checks.")

    # Ensure global progress is 100% for this phase at the end
    if progress_callback:
        progress_callback(int(((current_global_step_offset + total_ref_images_in_folder) / total_global_steps) * 100))

    # Return the new global step offset for the next phase
    return [face['encoding'] for face in top_faces], current_global_step_offset + total_ref_images_in_folder


def estimate_reference_analysis_time(reference_folder: str):
    image_files = [p for p in Path(reference_folder).rglob("*") if p.suffix.lower() in image_extensions]
    estimated_per_ref_image = PER_REF_IMAGE_ESTIMATION
    ref_images_estimate = float(len(image_files)) * estimated_per_ref_image
    print(f"[INFO] Found {len(image_files)} reference images to analyze, ~{ref_images_estimate}")
    return ref_images_estimate, len(image_files)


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


# Modified process_images to accept message_callback and progress_callback separately
def process_images(config, reference_encodings, message_callback: Callable = None, progress_callback: Callable = None,
                   current_global_step_offset=0, total_global_steps=1):
    source = Path(config['input_folder'])
    match_folder = Path(config['match_folder'])
    maybe_folder = Path(config['maybe_folder'])
    match_folder.mkdir(parents=True, exist_ok=True)
    maybe_folder.mkdir(parents=True, exist_ok=True)
    image_files = [p for p in Path(config['input_folder']).rglob("*") if p.suffix.lower() in image_extensions]

    match_threshold = float(config.get('match_threshold', MATCH_THR_DEFAULT))
    maybe_threshold = float(config.get('maybe_threshold', MAYBE_THR_DEFAULT))

    total_images_in_folder = len(image_files)
    current_image_step_local = 0

    if not source.exists():  # Changed from input_folder to source
        if message_callback: message_callback(f"[ERR] Input folder not found: {source}")
        # Ensure global progress is updated for this phase even if no images
        if progress_callback:
            progress_callback(int(((current_global_step_offset + total_images_in_folder) / total_global_steps) * 100))
        return current_global_step_offset + total_images_in_folder

    if message_callback: message_callback(f"[INFO] Processing {total_images_in_folder} images...")

    for i, image_file in enumerate(image_files):
        try:
            t0 = time.time()
            if message_callback: message_callback(f"Analyzing image: {image_file.name}")
            large_image = face_recognition.load_image_file(image_file)
            image = resize_image(large_image)
            boxes = face_recognition.face_locations(image)
            encodings = face_recognition.face_encodings(image, boxes)
            if not encodings:
                if message_callback: message_callback(f"[NOTICE] No faces found in {image_file.name}")
                min_dist = float('inf')  # Set min_dist for logging consistency
            else:
                min_dist = float('inf')
                for face in encodings:
                    distances = face_recognition.face_distance(reference_encodings, face)
                    current_min_dist = np.min(distances)
                    if current_min_dist < min_dist:
                        min_dist = current_min_dist

            target_folder = None
            if min_dist < match_threshold:
                target_folder = match_folder
                if message_callback: message_callback(f"[MATCH] {image_file.name} matched. Distance: {min_dist:.3f}")
            elif min_dist < maybe_threshold:
                target_folder = maybe_folder
                if message_callback: message_callback(
                    f"[MAYBE] {image_file.name} might match. Distance: {min_dist:.3f}")
            else:
                if message_callback: message_callback(
                    f"[SKIP] {image_file.name} no match. Min Distance: {min_dist:.3f}")

            if target_folder:
                target_folder.mkdir(parents=True, exist_ok=True)
                new_name = f"{image_file.stem}_d{min_dist:.3f}{image_file.suffix}"
                shutil.copy(image_file, target_folder / new_name)
                if message_callback: message_callback(f"Copied {image_file.name} to {target_folder.name}")

            if message_callback: message_callback(f"Finished image: {image_file.name} took: {time.time() - t0:.1f}s")

        except Exception as e:
            if message_callback: message_callback(f"[ERROR] Failed to process image {image_file.name}: {e}")

        current_image_step_local += 1
        if progress_callback:
            global_percent = int(((current_global_step_offset + current_image_step_local) / total_global_steps) * 100)
            progress_callback(global_percent)

    return current_global_step_offset + total_images_in_folder


# Modified process_videos to accept message_callback and progress_callback separately
def process_videos(config, reference_encodings, message_callback: Callable = None, progress_callback: Callable = None,
                   current_global_step_offset=0, total_global_steps=1):
    source_folder = Path(config['input_folder'])
    video_match_folder = Path(config['video_match_folder'])
    video_match_folder.mkdir(parents=True, exist_ok=True)
    match_threshold = float(config.get('match_threshold', MATCH_THR_DEFAULT))
    frame_interval = int(config.get('frame_interval', 30))

    if not source_folder.exists():
        if message_callback: message_callback(f"[ERR] Input folder not found: {source_folder}")
        # Ensure global progress is updated for this phase even if no videos
        return current_global_step_offset

    video_files = [p for p in source_folder.rglob("*") if p.suffix.lower() in video_extensions]

    if message_callback: message_callback(f"[INFO] Processing {len(video_files)} videos...")

    # Calculate total frames for all videos in this phase for accurate local progress
    total_frames_for_all_videos_in_phase = 0
    for video_file in video_files:
        try:
            cap = cv2.VideoCapture(str(video_file))
            if not cap.isOpened():
                continue
            frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            cap.release()
            total_frames_for_all_videos_in_phase += (frame_count // frame_interval) + (
                1 if frame_count % frame_interval != 0 else 0)
        except Exception:
            pass  # Ignore errors during estimation, actual errors handled below

    current_frames_processed_local = 0

    for video_file in video_files:
        try:
            t0 = time.time()
            if message_callback: message_callback(f"Analyzing video: {video_file.name}")
            cap = cv2.VideoCapture(str(video_file))
            if not cap.isOpened():
                if message_callback: message_callback(f"[WARNING] Could not open video: {video_file.name}")
                # Increment global step for this video's estimated frames even if skipped
                estimated_frames_for_this_video = (int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) // frame_interval) + (
                    1 if int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) % frame_interval != 0 else 0) if cap.isOpened() else 0
                current_frames_processed_local += estimated_frames_for_this_video
                if progress_callback:
                    global_percent = int(
                        ((current_global_step_offset + current_frames_processed_local) / total_global_steps) * 100)
                    progress_callback(global_percent)
                continue

            frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))

            found_match_in_video = False

            # Calculate the number of frames that would be processed for this video
            frames_to_process_in_this_video = (frame_count // frame_interval) + (
                1 if frame_count % frame_interval != 0 else 0)

            processed_frames_in_current_video_local_to_video = 0  # Track frames processed in this specific video

            for frame_num in range(0, frame_count, frame_interval):
                cap.set(cv2.CAP_PROP_POS_FRAMES, frame_num)
                ret, frame = cap.read()
                if not ret:
                    break

                rgb_frame = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB).copy()

                face_locations = face_recognition.face_locations(rgb_frame)
                face_encodings = face_recognition.face_encodings(rgb_frame, face_locations)

                for face_encoding in face_encodings:
                    distances = face_recognition.face_distance(reference_encodings, face_encoding)
                    if len(distances) > 0 and np.min(distances) < match_threshold:
                        found_match_in_video = True
                        break  # Found a match in this frame, no need to check other faces in frame

                processed_frames_in_current_video_local_to_video += 1  # Increment for each frame actually analyzed
                current_frames_processed_local += 1  # Increment for each frame analyzed globally

                if progress_callback:
                    global_percent = int(
                        ((current_global_step_offset + current_frames_processed_local) / total_global_steps) * 100)
                    progress_callback(global_percent)

                if found_match_in_video:
                    # If a match is found, add the remaining *estimated* frames for this video
                    # to current_frames_processed_local to ensure the progress bar accounts for the 'skipped' work.
                    remaining_frames_in_video_estimate = frames_to_process_in_this_video - processed_frames_in_current_video_local_to_video
                    current_frames_processed_local += remaining_frames_in_video_estimate
                    if progress_callback:
                        global_percent = int(
                            ((current_global_step_offset + current_frames_processed_local) / total_global_steps) * 100)
                        progress_callback(global_percent)
                    break  # Found a match in this video, no need to check further frames

            cap.release()

            if message_callback: message_callback(
                f"[INFO] Processed video: {video_file.name} total frames={frame_count} took: {time.time() - t0:.1f}s")

            if found_match_in_video:
                video_match_folder.mkdir(parents=True, exist_ok=True)
                newname = f"{video_file.stem}_matched{video_file.suffix}"
                shutil.copy2(video_file, video_match_folder / newname)
                if message_callback: message_callback(
                    f"[MATCH] {video_file.name} matched and copied to {video_match_folder.name}")
            else:
                if message_callback: message_callback(f"[SKIP] {video_file.name} no match.")

        except Exception as e:
            if message_callback: message_callback(f"[ERROR] Failed to process video {video_file.name}: {e}")
            # Even on error, try to advance progress for this video's estimated frames
            # This is a best effort to keep progress bar moving.
            try:
                cap = cv2.VideoCapture(str(video_file))
                if cap.isOpened():
                    estimated_frames_for_this_video = (int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) // frame_interval) + (
                        1 if int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) % frame_interval != 0 else 0)
                    current_frames_processed_local += estimated_frames_for_this_video - processed_frames_in_current_video_local_to_video  # Add remaining
                    if progress_callback:
                        global_percent = int(
                            ((current_global_step_offset + current_frames_processed_local) / total_global_steps) * 100)
                        progress_callback(global_percent)
                cap.release()
            except Exception:
                pass  # Ignore errors during error handling progress update

    return current_global_step_offset + total_frames_for_all_videos_in_phase


def main_with_progress(config: dict, message_callback: Callable = None, progress_callback: Callable = None,
                       total_steps: int = 1, reference_encodings=None, current_global_step_offset=0):
    if not message_callback:
        message_callback = print  # Fallback to print if no callback provided
    if not progress_callback:
        progress_callback = lambda p: print(f"Progress: {p}%")  # Fallback for progress

    # current_global_step is now passed in from the frontend after reference loading

    # Phase 2: Process Images
    message_callback("[INFO] Starting image processing...")
    current_global_step_offset = process_images(
        config,
        reference_encodings,
        message_callback=message_callback,
        progress_callback=progress_callback,
        current_global_step_offset=current_global_step_offset,
        total_global_steps=total_steps
    )

    # Phase 3: Process Videos
    message_callback("[INFO] Starting video processing...")
    current_global_step_offset = process_videos(
        config,
        reference_encodings,
        message_callback=message_callback,
        progress_callback=progress_callback,
        current_global_step_offset=current_global_step_offset,
        total_global_steps=total_steps
    )

    message_callback("[INFO] All processing complete.")


# Retained main function as per user's provided code for command-line execution
def main():
    config_file = sys.argv[1] if len(sys.argv) > 1 else "config.yaml"
    config_path = load_config(config_file)  # This returns a path string

    # Load the config dictionary from the path
    with open(config_path, "r", encoding="utf-8") as f:
        config_data = yaml.safe_load(f)

    # Call load_reference_faces with dummy global steps for CLI context
    reference_encodings, _ = load_reference_faces(config_data['reference_folder'], log_callback=print, top_n=5,
                                                  current_global_step_offset=0, total_global_steps=1)

    ref_time, ref_imageslen = estimate_reference_analysis_time(config_data['reference_folder'])  # Added ref estimation
    image_time, imageslen = estimate_image_analysis_time(config_data['input_folder'])
    video_time, frameslen = estimate_video_analysis_time(config_data['input_folder'],
                                                         int(config_data.get('frame_interval', 30)))
    total_est = ref_time + image_time + video_time  # Sum all estimations

    print(f"\n[SUMMARY] Estimated time:")
    print(f" - Reference Faces: ~{int(ref_time)} seconds ({ref_imageslen} images)")  # Added ref info
    print(f" - Images: ~{int(image_time)} seconds ({imageslen} images)")
    print(f" - Videos: ~{int(video_time)} seconds ({frameslen} frames)")
    print(f" - TOTAL: ~{int(total_est)} seconds\n")

    confirm_or_abort(total_est)

    # These calls are for the command-line version, not used by GUI's main_with_progress
    # Note: These will not report progress to the console in a global way, as main_with_progress does.
    # If global progress is needed for CLI, this part would need a refactor.
    # We need to pass the config_data dictionary, not the path string
    process_images(config_data, reference_encodings)
    process_videos(config_data, reference_encodings)


if __name__ == '__main__':
    main()
