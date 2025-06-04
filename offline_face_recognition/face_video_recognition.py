import os
import shutil
import cv2
import face_recognition
from pathlib import Path
import numpy as np
from collections import defaultdict


def estimate_video_processing_time(
    google_drive_path,
    frame_interval=30,
    seconds_per_frame=0.15  # average time to analyze 1 frame
):
    """
    Estimate processing time for videos in a folder based on frame sampling.

    Parameters:
        google_drive_path (str): Folder to scan recursively for videos.
        frame_interval (int): Process every Nth frame.
        seconds_per_frame (float): Estimated time to process a single frame.

    Returns:
        total_frames_to_process (int): Total frames expected to be processed.
        estimated_time_sec (float): Estimated total processing time in seconds.
    """
    google_drive_path = Path(google_drive_path)
    video_extensions = {'.mp4', '.mov', '.avi', '.mkv'}
    total_frames_to_process = 0
    video_paths = list(google_drive_path.rglob('*'))
    videos_found = 0

    for video_path in video_paths:
        if video_path.suffix.lower() not in video_extensions:
            continue

        cap = cv2.VideoCapture(str(video_path))
        if not cap.isOpened():
            print(f"[WARNING] Cannot open {video_path}")
            continue

        fps = cap.get(cv2.CAP_PROP_FPS)
        frame_count = cap.get(cv2.CAP_PROP_FRAME_COUNT)

        if fps <= 0 or frame_count <= 0:
            print(f"[WARNING] Invalid FPS/frame count in {video_path}")
            cap.release()
            continue

        frames_to_process = int(frame_count // frame_interval)
        total_frames_to_process += frames_to_process
        videos_found += 1
        cap.release()

    estimated_time_sec = total_frames_to_process * seconds_per_frame

    print(f"[INFO] Found {videos_found} videos")
    print(f"[INFO] Total frames to process: {total_frames_to_process}")
    print(f"[ESTIMATE] Processing time: ~{estimated_time_sec/60:.1f} minutes (~{int(estimated_time_sec)} seconds)")

    return total_frames_to_process, estimated_time_sec



# === CONFIG ===
REFERENCE_FOLDER = Path("reference_faces")
VIDEO_ROOT = Path("google_drive")
OUTPUT_FOLDER = Path("video_match")
FRAME_INTERVAL = 30  # frames (~1 second at 30fps)
DISTANCE_THRESHOLD = 0.35
VALID_VIDEO_EXTENSIONS = {".mp4", ".mov", ".avi", ".mkv"}


# Create output folder
OUTPUT_FOLDER.mkdir(exist_ok=True)

# === Load reference encodings ===
print("[INFO] Loading reference images...")
reference_encodings = []
for img_path in REFERENCE_FOLDER.glob("*"):
    try:
        image = face_recognition.load_image_file(img_path)
        encodings = face_recognition.face_encodings(image)
        if encodings:
            reference_encodings.append(encodings[0])
    except Exception as e:
        print(f"Failed to load {img_path.name}: {e}")
print(f"[INFO] Loaded {len(reference_encodings)} reference encodings")

# === Scan all video files ===
print("[INFO] Scanning video files...")
video_paths = [p for p in VIDEO_ROOT.rglob("*") if p.suffix.lower() in VALID_VIDEO_EXTENSIONS]
print(f"[INFO] Found {len(video_paths)} video files")

summary = []

# === Analyze each video ===
for video_path in video_paths:
    print(f"\n[PROCESSING] {video_path.name}")
    cap = cv2.VideoCapture(str(video_path))
    frame_count = 0
    match_frames = []

    if not cap.isOpened():
        print(f"Failed to open video: {video_path}")
        continue

    while True:
        ret, frame = cap.read()
        if not ret:
            break
        if frame_count % FRAME_INTERVAL == 0:
            rgb_frame = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB)
            face_locations = face_recognition.face_locations(rgb_frame)
            face_encodings = face_recognition.face_encodings(rgb_frame, face_locations)

            for face_encoding in face_encodings:
                distances = face_recognition.face_distance(reference_encodings, face_encoding)
                if len(distances) == 0:
                    continue
                best_distance = np.min(distances)
                if best_distance < DISTANCE_THRESHOLD:
                    match_frames.append(frame_count)
                    break  # Only need one match per frame
        frame_count += 1

    cap.release()

    # If matched, copy video and write frame log
    if match_frames:
        dest_video = OUTPUT_FOLDER / video_path.name
        dest_text = dest_video.with_suffix(".txt")
        shutil.copy2(video_path, dest_video)
        with open(dest_text, "w") as f:
            for fnum in match_frames:
                f.write(f"Frame {fnum}\n")
        print(f"[MATCH] Found {len(match_frames)} frames — copied to {dest_video.name}")
        summary.append((dest_video.name, len(match_frames)))
    else:
        print("[SKIPPED] No matching faces")

# === Create summary file ===
summary.sort(key=lambda x: -x[1])  # Sort by number of frames (descending)
with open(OUTPUT_FOLDER / "summary.txt", "w") as f:
    for video_name, count in summary:
        f.write(f"{video_name}: {count} frames with match\n")

print("\n[COMPLETE] Matching videos copied and summary generated.")
