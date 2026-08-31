"""
Face and Video Recognition Backend Module

This module provides the core functionality for the Face & Video Classifier application.
It handles loading reference face encodings, analyzing images and videos for face matches,
and organizing results into match/maybe folders based on configurable similarity thresholds.

Main workflow:
1. Load and validate reference face images from a folder
2. Generate face encodings and select top quality faces with diversity
3. Process input images/videos to find matching faces
4. Copy matching files to appropriate output folders

Configuration File Format (YAML):
    input_folder: Path to folder containing images/videos to scan
    reference_folder: Path to folder containing reference face images
    match_folder: Output folder for confident matches (distance < match_threshold)
    maybe_folder: Output folder for potential matches (match_threshold < distance < maybe_threshold)
    video_match_folder: Output folder for matched videos
    match_threshold: Distance threshold for confident matches (default: 0.35, range: 0.0-1.0)
    maybe_threshold: Distance threshold for potential matches (default: 0.5, range: 0.0-1.0)
    frame_interval: For videos, process every Nth frame (default: 30)

Distance Scores:
    - 0.0 = Perfect match (identical faces)
    - 0.35 = Very similar (confident match)
    - 0.5 = Similar (potential match, review recommended)
    - 1.0 = Completely different (no match)

Author: Ron Misgav
Version: 1.0.0
"""

import os
import sys
import cv2
import face_recognition
import shutil
from pathlib import Path
from typing import Callable, List, Dict, Tuple, Optional
from tqdm import tqdm
import time
import numpy as np
from sklearn.metrics.pairwise import cosine_distances
import logging

# Configure logger for this module
logger = logging.getLogger(__name__)
if not logger.handlers:
    logger.addHandler(logging.NullHandler())


# Processing optimization constants
MAX_DIMENSION = 2000       # pixels; maximum image size to improve processing speed
PER_FRAME_ESTIMATION = 2.5 # seconds; estimated processing time per image (max dimension 2000)

# Face matching thresholds (distance scores from 0.0=perfect match to 1.0=complete mismatch)
MATCH_THR_DEFAULT = 0.35   # Strict threshold for confident matches
MAYBE_THR_DEFAULT = 0.5    # Upper threshold for potential matches requiring review

# Supported file formats
video_extensions = ('.mp4', '.avi', '.mov', '.mkv')
image_extensions = ('.jpg', '.jpeg', '.png', '.bmp', '.tiff')

def load_config(config_path: str = 'config.yaml') -> str:
    """
    Get the absolute path to a resource, works for development and for PyInstaller.
    
    Args:
        config_path: Relative path to the config file (default: 'config.yaml')
        
    Returns:
        Absolute path to the config file
    """
    if hasattr(sys, '_MEIPASS'):
        # If running as a bundled executable
        return os.path.join(sys._MEIPASS, config_path)
    # If running as a normal Python script
    return os.path.join(os.path.abspath("."), config_path)

def score_diversity_from_top(
    scored_faces: List[Dict], 
    top_n: int, 
    diversity_threshold: float
) -> List[Dict]:
    """
    Filter faces by diversity, keeping top-N quality faces and adding diverse alternatives.
    
    This implements a two-step strategy for robust face recognition:
    1. All top_n highest-quality faces are always included (marked with diversity=inf)
    2. Additional faces are included if they are sufficiently different from the top-N set
       (diversity score > diversity_threshold)
    
    Args:
        scored_faces: List of face dicts with 'encoding' and 'score' keys
        top_n: Number of top-quality faces to always include
        diversity_threshold: Minimum diversity score (cosine distance) for additional faces
        
    Returns:
        Filtered list of face dicts with added 'diversity' field, sorted by diversity (descending)
    """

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

def load_reference_faces(
    reference_folder: str, 
    log_callback: Optional[Callable[[str], None]] = None, 
    top_n: int = 5,
    progress_callback: Optional[Callable[[int], None]] = None
) -> List[np.ndarray]:
    """
    Load and filter reference face encodings from a folder.
    
    Performs quality checks on reference images including:
    - Face detection (exactly 1 face per image)
    - Minimum face size (at least 10,000 pixels)
    - Image sharpness (Laplacian variance > 50)
    - Brightness levels (80-180 on 0-255 scale)
    - Diversity filtering to ensure varied angles/lighting
    
    Args:
        reference_folder: Path to folder containing reference images
        log_callback: Optional callback function for logging messages (receives message string)
        top_n: Number of highest-quality faces to select as baseline (default: 5)
        progress_callback: Optional callback for progress updates (receives percentage 0-100)
        
    Returns:
        List of face encodings (numpy arrays) ready for comparison
    """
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

    for idx, image_file in enumerate(image_paths):
        # Report progress
        if progress_callback:
            progress = int((idx / len(image_paths)) * 100)
            progress_callback(progress)
        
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
        score = sharpness * (1 + face_size_norm)  # Boost large sharp faces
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



def estimate_image_analysis_time(source_folder: str) -> Tuple[float, int]:
    """
    Estimate processing time and count images in a folder.
    
    Args:
        source_folder: Path to folder containing images
        
    Returns:
        Tuple of (estimated_seconds, image_count)
    """
    image_files = [p for p in Path(source_folder).rglob("*") if p.suffix.lower() in image_extensions]
    estimated_per_image = PER_FRAME_ESTIMATION
    images_estimate = float(len(image_files)) * estimated_per_image
    logger.info(f"Found {len(image_files)} images to analyze, ~{images_estimate:.1f} seconds estimated")
    return images_estimate, len(image_files)

def estimate_video_analysis_time(source_folder: str, frame_interval: int) -> Tuple[float, int]:
    """
    Estimate video processing time and count frames to analyze.
    
    Scans all video files and estimates based on frame_interval sampling.
    
    Args:
        source_folder: Path to folder containing video files
        frame_interval: Process every Nth frame (e.g., 30 = every 30th frame)
        
    Returns:
        Tuple of (estimated_seconds, total_frames_to_process)
    """
    total_frames_to_check = 0
    video_paths = [p for p in Path(source_folder).rglob("*") if p.suffix.lower() in video_extensions]
    logger.info(f"Found {len(video_paths)} video files to scan...")

    for video_path in video_paths:
        try:
            cap = cv2.VideoCapture(str(video_path))
            if not cap.isOpened():
                logger.warning(f"Could not open video: {video_path}")
                continue

            frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            cap.release()
            est_frames = int(frame_count // frame_interval)

            logger.debug(f"{video_path.name}: {frame_count} frames, ~{est_frames} to analyze")
            total_frames_to_check += est_frames
        except Exception as e:
            logger.error(f"While analyzing {video_path}: {e}")

    est_seconds = total_frames_to_check * 0.4
    logger.info(f"Estimated {total_frames_to_check} frames to analyze, ~{int(est_seconds)} seconds")
    return est_seconds, total_frames_to_check

def confirm_or_abort(estimated_seconds):
    minutes = estimated_seconds / 60
    print(f"Estimated total analysis time: {int(minutes)} minutes.")
    answer = input("Continue? [Y/n]: ").strip().lower()
    if answer not in ('y', ''):
        print("Aborted by user.")
        sys.exit(0)

def resize_image(image_large: np.ndarray, max_dim: int = MAX_DIMENSION) -> np.ndarray:
    """
    Resize image to fit within max dimension while maintaining aspect ratio.
    
    Used to speed up processing by reducing image size before face detection.
    
    Args:
        image_large: Input image as numpy array
        max_dim: Maximum width or height in pixels (default: 2000)
        
    Returns:
        Resized image maintaining aspect ratio
    """
    h, w = image_large.shape[:2]
    scale = min(MAX_DIMENSION / h, MAX_DIMENSION / w, 1.0)
    image = cv2.resize(image_large, (0, 0), fx=scale, fy=scale)
    return image

def process_images(
    config: Dict, 
    reference_encodings: List[np.ndarray], 
    log_callback: Optional[Callable[[str], None]] = None, 
    progress_callback: Optional[Callable[[], None]] = None
) -> None:
    """
    Process all images in input folder and sort by face matching.
    
    Compares faces in each image against reference encodings and copies
    matched/maybe images to respective output folders with distance scores.
    
    Output folder naming convention:
    - match_folder: Confident matches (distance < match_threshold)
    - maybe_folder: Potential matches requiring review (match_threshold < distance < maybe_threshold)
    
    Args:
        config: Configuration dict with:
            - 'input_folder': Source folder for images
            - 'match_folder': Output folder for confident matches
            - 'maybe_folder': Output folder for potential matches
            - 'match_threshold': Distance threshold for confident matches
            - 'maybe_threshold': Distance threshold for potential matches
        reference_encodings: List of reference face encodings
        log_callback: Optional callback for logging messages
        progress_callback: Optional callback invoked after each image processed
    """
    source = Path(config['input_folder'])
    match_folder = Path(config['match_folder'])
    maybe_folder = Path(config['maybe_folder'])
    match_folder.mkdir(parents=True, exist_ok=True)
    maybe_folder.mkdir(parents=True, exist_ok=True)
    image_files = [p for p in Path(config['input_folder']).rglob("*") if p.suffix.lower() in image_extensions]

    for image_file in tqdm(image_files, desc="Processing data", file=sys.stderr):
        t0=time.time()
        try:
            large_image = face_recognition.load_image_file(image_file)
            image = resize_image(large_image)
            boxes = face_recognition.face_locations(image)
            encodings = face_recognition.face_encodings(image, boxes)
            if not encodings:
                if log_callback:
                    log_callback(f"[NOTICE] No faces found in image: {image_file.name}")
                if progress_callback:
                    progress_callback()
                continue
            min_dist = float('inf')
            for face in encodings:
                distances = face_recognition.face_distance(reference_encodings, face)
                dist = min(distances)
                if dist < min_dist:
                    min_dist = dist
                match_threshold = float(config.get('match_threshold', MATCH_THR_DEFAULT))
                maybe_threshold = float(config.get('maybe_threshold', MAYBE_THR_DEFAULT))
                if dist < match_threshold:
                    new_name = f"{image_file.stem}_d{dist:.3f}{image_file.suffix}"
                    shutil.copy(image_file, match_folder / new_name)
                    break
                elif dist < maybe_threshold:
                    new_name = f"{image_file.stem}_d{dist:.3f}{image_file.suffix}"
                    shutil.copy(image_file, maybe_folder / new_name)
                    break
            if log_callback:
                log_callback(f"[INFO] Scanned image: {image_file.name}: distance={min_dist:.3f}  took: {time.time() - t0:.1f}s")
            if progress_callback:
                progress_callback()
        except Exception as e:
            if log_callback:
                log_callback(f"[ERROR] Failed to process image {image_file.name}: {e}")
            logger.error(f"Error processing image {image_file}: {e}")
            if progress_callback:
                progress_callback()



def process_videos(
    config: Dict, 
    reference_encodings: List[np.ndarray], 
    log_callback: Optional[Callable[[str], None]] = None, 
    progress_callback: Optional[Callable[[], None]] = None
) -> None:
    """
    Process all videos in input folder and copy matched videos to output.
    
    Scans videos at frame_interval spacing for face matches. Copies entire video
    to output folder if any frames match, with match count in filename.
    
    Output naming convention:
    - video_match_folder: Videos with faces matching reference encodings
    
    Args:
        config: Configuration dict with:
            - 'input_folder': Source folder for videos
            - 'video_match_folder': Output folder for matched videos
            - 'match_threshold': Distance threshold for face matches
            - 'frame_interval': Process every Nth frame
        reference_encodings: List of reference face encodings
        log_callback: Optional callback for logging messages
        progress_callback: Optional callback invoked after each frame processed
    """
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

def main_with_progress(
    config: Dict, 
    progress_callback: Optional[Callable] = None, 
    total_steps: Optional[int] = None, 
    reference_encodings: Optional[List[np.ndarray]] = None
) -> None:
    """
    Main processing pipeline with progress tracking.
    
    Processes both images and videos in sequence, with progress updates.
    Progress callback receives percent parameter for progress bar updates.
    
    Args:
        config: Configuration dictionary with folder paths and thresholds
        progress_callback: Optional callback that receives percent (0-100) for progress
        total_steps: Total number of images/frames to process (for percent calculation)
        reference_encodings: List of reference face encodings to match against
    """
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
