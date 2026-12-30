"""
Face and Video Recognition Backend Module

Provides offline face recognition for images and videos, supporting:
- Single-person mode (flat reference_folder) for backward compatibility
- Multi-person mode (subfolders inside reference_folder, e.g. reference_faces/Maayan/, reference_faces/Noam/)
- Configurable reference image quality & diversity rules (via reference_rules.py)
- Multi-face detection within each photo (identifies all known people in the same image)
- Safe unique output filenames (never overwrites collisions from different input subfolders)
- Global progress reporting across reference loading, images, and videos

Author: Ron Misgav
Version: 2.0.0
"""

import os
import sys
import cv2
import face_recognition
import shutil
import time
import logging
import yaml
import numpy as np
from pathlib import Path
from typing import Callable, List, Dict, Tuple, Optional, Any

from reference_rules import (
    ReferenceRules,
    REFERENCE_IMAGE_EXTENSIONS,
    analyze_reference_images,
)

# Configure logger for this module
logger = logging.getLogger(__name__)
if not logger.handlers:
    logger.addHandler(logging.NullHandler())

# Processing optimization constants
MAX_DIMENSION = 2000  # pixels; maximum image size to improve processing speed
PER_FRAME_ESTIMATION = 2.5  # seconds; estimated processing time per image
PER_REF_IMAGE_ESTIMATION = 0.5  # seconds; estimated processing time per reference image

# Face matching thresholds (distance scores from 0.0=perfect match to 1.0=complete mismatch)
MATCH_THR_DEFAULT = 0.35  # Strict threshold for confident matches
MAYBE_THR_DEFAULT = 0.50  # Upper threshold for potential matches requiring review

# Supported file formats
video_extensions = ('.mp4', '.avi', '.mov', '.mkv')
image_extensions = REFERENCE_IMAGE_EXTENSIONS  # includes .jpg, .jpeg, .png, .bmp, .tiff, .webp


def load_config(config_path: str = 'config.yaml') -> str:
    """
    Get the absolute path to a config/resource file, works for development and PyInstaller.
    """
    if hasattr(sys, '_MEIPASS'):
        candidate = os.path.join(os.path.dirname(sys.executable), config_path)
        if os.path.exists(candidate):
            return candidate
        return os.path.join(sys._MEIPASS, config_path)
    return os.path.join(os.path.abspath("."), config_path)


def _unique_dest_path(target_folder: Path, filename: str) -> Path:
    """Return a non-colliding path inside target_folder by appending _1, _2, etc. if needed."""
    dest = target_folder / filename
    if not dest.exists():
        return dest
    stem = Path(filename).stem
    suffix = Path(filename).suffix
    counter = 1
    while True:
        candidate = target_folder / f"{stem}_{counter}{suffix}"
        if not candidate.exists():
            return candidate
        counter += 1


def discover_people(reference_folder: str) -> List[Tuple[str, Path]]:
    """
    Discover people in the reference folder.

    - If subdirectories contain images, each subdirectory name is treated as a person name.
    - Otherwise, if the root folder itself contains images, it is treated as a single person
      named after the folder (backward-compatible single-child mode).

    Returns:
        List of (person_name, folder_path) tuples.
    """
    ref_path = Path(reference_folder)
    if not ref_path.exists():
        return []

    subdirs = sorted(
        d for d in ref_path.iterdir()
        if d.is_dir() and any(
            p.is_file() and p.suffix.lower() in image_extensions
            for p in d.rglob("*")
        )
    )
    if subdirs:
        return [(d.name, d) for d in subdirs]

    has_root_images = any(
        p.is_file() and p.suffix.lower() in image_extensions
        for p in ref_path.iterdir()
    )
    if has_root_images:
        return [(ref_path.name, ref_path)]

    return []


def load_reference_people(
    reference_folder: str,
    rules: Optional[ReferenceRules] = None,
    log_callback: Optional[Callable[[str], None]] = None,
    progress_callback: Optional[Callable[[int], None]] = None,
    current_global_step_offset: int = 0,
    total_global_steps: int = 1,
) -> Tuple[Dict[str, List[np.ndarray]], Dict[str, Dict[str, Any]], int]:
    """
    Load and validate reference face encodings for all people in reference_folder.

    Returns:
        Tuple of:
        - people_encodings: {person_name: [encoding, ...]}
        - people_reports:   {person_name: report_dict from analyze_reference_images}
        - new_step_offset:  updated global step offset
    """
    rules = rules or ReferenceRules()
    people = discover_people(reference_folder)
    safe_total = max(total_global_steps, 1)

    if not people:
        if log_callback:
            log_callback(f"[ERR] No reference images found in {reference_folder}")
        return {}, {}, current_global_step_offset

    if log_callback and len(people) > 1:
        names = ", ".join(name for name, _ in people)
        log_callback(f"[INFO] Multi-person mode detected ({len(people)} people): {names}")

    people_encodings: Dict[str, List[np.ndarray]] = {}
    people_reports: Dict[str, Dict[str, Any]] = {}
    offset = current_global_step_offset

    for person_name, person_folder in people:
        report = analyze_reference_images(
            str(person_folder),
            rules=rules,
            log_callback=log_callback,
            progress_callback=progress_callback,
            current_global_step_offset=offset,
            total_global_steps=safe_total,
        )
        offset = report["step_offset"]
        people_reports[person_name] = report
        encs = [item["encoding"] for item in report["selected"]]
        if encs:
            people_encodings[person_name] = encs

    if progress_callback:
        progress_callback(min(100, int((offset / safe_total) * 100)))

    return people_encodings, people_reports, offset


def load_reference_faces(
    reference_folder: str,
    log_callback: Optional[Callable[[str], None]] = None,
    progress_callback: Optional[Callable[[int], None]] = None,
    current_global_step_offset: int = 0,
    total_global_steps: int = 1,
    top_n: int = 5,
    rules: Optional[ReferenceRules] = None,
) -> Tuple[List[np.ndarray], int]:
    """
    Backward-compatible helper returning a flat list of reference encodings and step offset.
    """
    if rules is None:
        rules = ReferenceRules(top_n=top_n)
    people_encodings, _, offset = load_reference_people(
        reference_folder,
        rules=rules,
        log_callback=log_callback,
        progress_callback=progress_callback,
        current_global_step_offset=current_global_step_offset,
        total_global_steps=total_global_steps,
    )
    flat_encodings = [enc for encs in people_encodings.values() for enc in encs]
    return flat_encodings, offset


def estimate_reference_analysis_time(reference_folder: str) -> Tuple[float, int]:
    """Estimate processing time and count reference images in a folder."""
    ref_path = Path(reference_folder)
    if not ref_path.exists():
        return 0.0, 0
    image_files = [p for p in ref_path.rglob("*") if p.is_file() and p.suffix.lower() in image_extensions]
    est = float(len(image_files)) * PER_REF_IMAGE_ESTIMATION
    logger.info(f"Found {len(image_files)} reference images to analyze, ~{est:.1f}s estimated")
    return est, len(image_files)


def estimate_image_analysis_time(source_folder: str) -> Tuple[float, int]:
    """Estimate processing time and count images in a folder."""
    src = Path(source_folder)
    if not src.exists():
        return 0.0, 0
    image_files = [p for p in src.rglob("*") if p.is_file() and p.suffix.lower() in image_extensions]
    est = float(len(image_files)) * PER_FRAME_ESTIMATION
    logger.info(f"Found {len(image_files)} images to analyze, ~{est:.1f}s estimated")
    return est, len(image_files)


def estimate_video_analysis_time(source_folder: str, frame_interval: int) -> Tuple[float, int]:
    """Estimate video processing time and count frames to analyze."""
    frame_interval = max(1, int(frame_interval))
    total_frames_to_check = 0
    src = Path(source_folder)
    if not src.exists():
        return 0.0, 0

    video_paths = [p for p in src.rglob("*") if p.is_file() and p.suffix.lower() in video_extensions]
    logger.info(f"Found {len(video_paths)} video files to scan...")

    for video_path in video_paths:
        cap = None
        try:
            cap = cv2.VideoCapture(str(video_path))
            if not cap.isOpened():
                logger.warning(f"Could not open video: {video_path}")
                continue
            frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            est_frames = (frame_count // frame_interval) + (1 if frame_count % frame_interval != 0 else 0)
            total_frames_to_check += est_frames
        except Exception as e:
            logger.error(f"While analyzing {video_path}: {e}")
        finally:
            if cap is not None:
                cap.release()

    est_seconds = total_frames_to_check * 0.4
    logger.info(f"Estimated {total_frames_to_check} frames to analyze, ~{int(est_seconds)}s")
    return est_seconds, total_frames_to_check


def confirm_or_abort(estimated_seconds: float) -> None:
    minutes = estimated_seconds / 60
    print(f"Estimated total analysis time: {int(minutes)} minutes.")
    answer = input("Continue? [Y/n]: ").strip().lower()
    if answer not in ('y', ''):
        print("Aborted by user.")
        sys.exit(0)


def resize_image(image_large: np.ndarray, max_dim: int = MAX_DIMENSION) -> np.ndarray:
    """
    Resize image to fit within max_dim while maintaining aspect ratio.
    """
    h, w = image_large.shape[:2]
    scale = min(max_dim / h, max_dim / w, 1.0)
    if scale >= 1.0:
        return image_large
    return cv2.resize(image_large, (0, 0), fx=scale, fy=scale)


def _normalize_people_encodings(
    reference_encodings: Any,
) -> Dict[str, List[np.ndarray]]:
    """Accept either Dict[name, List[enc]] or flat List[enc] for backward compatibility."""
    if isinstance(reference_encodings, dict):
        return reference_encodings
    return {"default": list(reference_encodings or [])}


def identify_faces_in_image(
    image_path: str,
    people_encodings: Dict[str, List[np.ndarray]],
    match_threshold: float = MATCH_THR_DEFAULT,
    maybe_threshold: float = MAYBE_THR_DEFAULT,
) -> Dict[str, Any]:
    """
    Detect all faces in a single image and identify which known people appear in it.

    Returns:
        {
            "image": str,
            "total_faces": int,
            "faces": [
                {
                    "box": {"top": int, "right": int, "bottom": int, "left": int},
                    "best_person": Optional[str],
                    "distance": float,
                    "status": "match" | "maybe" | "unknown",
                    "all_distances": {person_name: float}
                }, ...
            ],
            "matched_people": List[str],
            "maybe_people": List[str],
        }
    """
    large_image = face_recognition.load_image_file(image_path)
    image = resize_image(large_image)
    boxes = face_recognition.face_locations(image)
    encodings = face_recognition.face_encodings(image, boxes)

    faces_out: List[Dict[str, Any]] = []
    matched_people = set()
    maybe_people = set()

    for box, enc in zip(boxes, encodings):
        top, right, bottom, left = box
        all_distances: Dict[str, float] = {}
        best_person = None
        best_dist = float('inf')

        for person_name, ref_encs in people_encodings.items():
            if not ref_encs:
                continue
            dists = face_recognition.face_distance(ref_encs, enc)
            person_min = float(np.min(dists))
            all_distances[person_name] = round(person_min, 4)
            if person_min < best_dist:
                best_dist = person_min
                best_person = person_name

        if best_dist < match_threshold:
            status = "match"
            if best_person:
                matched_people.add(best_person)
        elif best_dist < maybe_threshold:
            status = "maybe"
            if best_person:
                maybe_people.add(best_person)
        else:
            status = "unknown"

        faces_out.append({
            "box": {"top": top, "right": right, "bottom": bottom, "left": left},
            "best_person": best_person if status != "unknown" else None,
            "distance": round(best_dist, 4) if best_dist != float('inf') else None,
            "status": status,
            "all_distances": all_distances,
        })

    return {
        "image": str(image_path),
        "total_faces": len(faces_out),
        "faces": faces_out,
        "matched_people": sorted(matched_people),
        "maybe_people": sorted(maybe_people - matched_people),
    }


def process_images(
    config: Dict[str, Any],
    reference_encodings: Any,
    message_callback: Optional[Callable[[str], None]] = None,
    progress_callback: Optional[Callable[[int], None]] = None,
    current_global_step_offset: int = 0,
    total_global_steps: int = 1,
) -> int:
    """
    Process all images in input folder, supporting single-person and multi-person modes.

    In multi-person mode (2+ people in reference_encodings):
    - Each matched person gets a copy in match_folder/<person_name>/
    - Each maybe person gets a copy in maybe_folder/<person_name>/
    - Images with 2+ confidently matched target people also get copied to
      match_folder/_multi_match/ (or config['multi_match_folder'] if specified).

    In single-person mode:
    - Preserves original behavior, copying directly into match_folder / maybe_folder.
    """
    people_encodings = _normalize_people_encodings(reference_encodings)
    multi_person = len(people_encodings) > 1
    safe_total = max(total_global_steps, 1)

    source = Path(config['input_folder'])
    match_folder = Path(config['match_folder'])
    maybe_folder = Path(config['maybe_folder'])
    multi_match_folder = Path(config.get('multi_match_folder') or (match_folder / "_multi_match"))

    match_folder.mkdir(parents=True, exist_ok=True)
    maybe_folder.mkdir(parents=True, exist_ok=True)

    if not source.exists():
        if message_callback:
            message_callback(f"[ERR] Input folder not found: {source}")
        return current_global_step_offset

    image_files = [p for p in source.rglob("*") if p.is_file() and p.suffix.lower() in image_extensions]
    match_threshold = float(config.get('match_threshold', MATCH_THR_DEFAULT))
    maybe_threshold = float(config.get('maybe_threshold', MAYBE_THR_DEFAULT))

    total_images = len(image_files)
    if message_callback:
        message_callback(f"[INFO] Processing {total_images} images ({len(people_encodings)} person(s))...")

    match_count = 0
    maybe_count = 0
    multi_count = 0

    for idx, image_file in enumerate(image_files, start=1):
        try:
            t0 = time.time()
            if message_callback:
                message_callback(f"Analyzing image: {image_file.name}")

            result = identify_faces_in_image(
                str(image_file),
                people_encodings,
                match_threshold=match_threshold,
                maybe_threshold=maybe_threshold,
            )

            if result["total_faces"] == 0:
                if message_callback:
                    message_callback(f"[NOTICE] No faces found in {image_file.name}")
            else:
                # Best distance per person across all faces in the image
                best_per_person: Dict[str, float] = {}
                for face in result["faces"]:
                    for pname, dist in face["all_distances"].items():
                        if pname not in best_per_person or dist < best_per_person[pname]:
                            best_per_person[pname] = dist

                matched_people = result["matched_people"]
                maybe_people = result["maybe_people"]

                if matched_people:
                    match_count += 1
                    for pname in matched_people:
                        dist = best_per_person.get(pname, 0.0)
                        dest_dir = (match_folder / pname) if multi_person else match_folder
                        dest_dir.mkdir(parents=True, exist_ok=True)
                        new_name = f"{image_file.stem}_d{dist:.3f}{image_file.suffix}"
                        shutil.copy2(image_file, _unique_dest_path(dest_dir, new_name))
                        if message_callback:
                            tag = f"[{pname}] " if multi_person else ""
                            message_callback(f"[MATCH] {tag}{image_file.name} (d={dist:.3f}) -> {dest_dir.name}")

                    if multi_person and len(matched_people) >= 2:
                        multi_count += 1
                        multi_match_folder.mkdir(parents=True, exist_ok=True)
                        joined = "+".join(matched_people)
                        new_name = f"{image_file.stem}_{joined}{image_file.suffix}"
                        shutil.copy2(image_file, _unique_dest_path(multi_match_folder, new_name))
                        if message_callback:
                            message_callback(f"[MULTI] {image_file.name} contains {joined} -> {multi_match_folder.name}")

                if maybe_people:
                    maybe_count += 1
                    for pname in maybe_people:
                        dist = best_per_person.get(pname, 0.0)
                        dest_dir = (maybe_folder / pname) if multi_person else maybe_folder
                        dest_dir.mkdir(parents=True, exist_ok=True)
                        new_name = f"{image_file.stem}_d{dist:.3f}{image_file.suffix}"
                        shutil.copy2(image_file, _unique_dest_path(dest_dir, new_name))
                        if message_callback:
                            tag = f"[{pname}] " if multi_person else ""
                            message_callback(f"[MAYBE] {tag}{image_file.name} (d={dist:.3f}) -> {dest_dir.name}")

                if not matched_people and not maybe_people:
                    best_overall = min(best_per_person.values()) if best_per_person else float('inf')
                    if message_callback:
                        message_callback(f"[SKIP] {image_file.name} no match (min d={best_overall:.3f})")

            if message_callback:
                message_callback(
                    f"Finished {image_file.name} ({result['total_faces']} face(s)) in {time.time() - t0:.1f}s"
                )
        except Exception as e:
            if message_callback:
                message_callback(f"[ERROR] Failed to process image {image_file.name}: {e}")

        if progress_callback:
            global_percent = min(100, int(((current_global_step_offset + idx) / safe_total) * 100))
            progress_callback(global_percent)

    if message_callback:
        extra = f", multi-person photos={multi_count}" if multi_person else ""
        message_callback(f"[INFO] Image summary: matched={match_count}, maybe={maybe_count}{extra} / {total_images}")

    return current_global_step_offset + total_images


def process_videos(
    config: Dict[str, Any],
    reference_encodings: Any,
    message_callback: Optional[Callable[[str], None]] = None,
    progress_callback: Optional[Callable[[int], None]] = None,
    current_global_step_offset: int = 0,
    total_global_steps: int = 1,
) -> int:
    """
    Process all videos in input folder and copy matched videos to video_match_folder.
    Stops scanning a video early once all known people are matched (in single-person mode,
    stops at first match).
    """
    people_encodings = _normalize_people_encodings(reference_encodings)
    multi_person = len(people_encodings) > 1
    safe_total = max(total_global_steps, 1)

    source_folder = Path(config['input_folder'])
    video_match_folder = Path(config['video_match_folder'])
    video_match_folder.mkdir(parents=True, exist_ok=True)
    match_threshold = float(config.get('match_threshold', MATCH_THR_DEFAULT))
    frame_interval = max(1, int(config.get('frame_interval', 30)))

    if not source_folder.exists():
        if message_callback:
            message_callback(f"[ERR] Input folder not found: {source_folder}")
        return current_global_step_offset

    video_files = [p for p in source_folder.rglob("*") if p.is_file() and p.suffix.lower() in video_extensions]
    if message_callback:
        message_callback(f"[INFO] Processing {len(video_files)} videos...")

    total_frames_for_phase = 0
    video_frame_estimates: Dict[Path, int] = {}
    for video_file in video_files:
        cap = None
        try:
            cap = cv2.VideoCapture(str(video_file))
            if cap.isOpened():
                fc = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
                est = (fc // frame_interval) + (1 if fc % frame_interval != 0 else 0)
                video_frame_estimates[video_file] = est
                total_frames_for_phase += est
        except Exception:
            pass
        finally:
            if cap is not None:
                cap.release()

    current_frames_local = 0

    for video_file in video_files:
        processed_in_video = 0
        est_for_video = video_frame_estimates.get(video_file, 0)
        cap = None
        try:
            t0 = time.time()
            if message_callback:
                message_callback(f"Analyzing video: {video_file.name}")

            cap = cv2.VideoCapture(str(video_file))
            if not cap.isOpened():
                if message_callback:
                    message_callback(f"[WARNING] Could not open video: {video_file.name}")
                current_frames_local += est_for_video
                if progress_callback:
                    progress_callback(min(100, int(((current_global_step_offset + current_frames_local) / safe_total) * 100)))
                continue

            frame_count = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
            matched_people = set()

            for frame_num in range(0, frame_count, frame_interval):
                cap.set(cv2.CAP_PROP_POS_FRAMES, frame_num)
                ret, frame = cap.read()
                if not ret:
                    break

                rgb_frame = cv2.cvtColor(frame, cv2.COLOR_BGR2RGB).copy()
                face_locations = face_recognition.face_locations(rgb_frame)
                face_encodings = face_recognition.face_encodings(rgb_frame, face_locations)

                for face_encoding in face_encodings:
                    for pname, ref_encs in people_encodings.items():
                        if pname in matched_people or not ref_encs:
                            continue
                        distances = face_recognition.face_distance(ref_encs, face_encoding)
                        if len(distances) > 0 and float(np.min(distances)) < match_threshold:
                            matched_people.add(pname)

                processed_in_video += 1
                current_frames_local += 1

                if progress_callback:
                    progress_callback(min(100, int(((current_global_step_offset + current_frames_local) / safe_total) * 100)))

                if len(matched_people) >= len(people_encodings):
                    break

            remaining = max(0, est_for_video - processed_in_video)
            current_frames_local += remaining
            if progress_callback:
                progress_callback(min(100, int(((current_global_step_offset + current_frames_local) / safe_total) * 100)))

            if message_callback:
                message_callback(
                    f"[INFO] Processed video: {video_file.name} total frames={frame_count} took: {time.time() - t0:.1f}s"
                )

            if matched_people:
                if multi_person:
                    label = "+".join(sorted(matched_people))
                    newname = f"{video_file.stem}_{label}_matched{video_file.suffix}"
                else:
                    newname = f"{video_file.stem}_matched{video_file.suffix}"
                shutil.copy2(video_file, _unique_dest_path(video_match_folder, newname))
                if message_callback:
                    message_callback(f"[MATCH] {video_file.name} ({', '.join(sorted(matched_people))}) -> {video_match_folder.name}")
            else:
                if message_callback:
                    message_callback(f"[SKIP] {video_file.name} no match.")

        except Exception as e:
            if message_callback:
                message_callback(f"[ERROR] Failed to process video {video_file.name}: {e}")
            remaining = max(0, est_for_video - processed_in_video)
            current_frames_local += remaining
            if progress_callback:
                progress_callback(min(100, int(((current_global_step_offset + current_frames_local) / safe_total) * 100)))
        finally:
            if cap is not None:
                cap.release()

    return current_global_step_offset + total_frames_for_phase


def main_with_progress(
    config: Dict[str, Any],
    message_callback: Optional[Callable[[str], None]] = None,
    progress_callback: Optional[Callable[[int], None]] = None,
    total_steps: int = 1,
    reference_encodings: Optional[Any] = None,
    current_global_step_offset: int = 0,
) -> None:
    """
    Main processing pipeline (images, then videos) with global progress tracking.
    """
    if not message_callback:
        message_callback = print
    if not progress_callback:
        progress_callback = lambda p: print(f"Progress: {p}%")

    message_callback("[INFO] Starting image processing...")
    current_global_step_offset = process_images(
        config,
        reference_encodings,
        message_callback=message_callback,
        progress_callback=progress_callback,
        current_global_step_offset=current_global_step_offset,
        total_global_steps=total_steps,
    )

    message_callback("[INFO] Starting video processing...")
    process_videos(
        config,
        reference_encodings,
        message_callback=message_callback,
        progress_callback=progress_callback,
        current_global_step_offset=current_global_step_offset,
        total_global_steps=total_steps,
    )

    message_callback("[INFO] All processing complete.")


def main():
    config_file = sys.argv[1] if len(sys.argv) > 1 else "config.yaml"
    config_path = load_config(config_file)

    with open(config_path, "r", encoding="utf-8") as f:
        config_data = yaml.safe_load(f) or {}

    rules = ReferenceRules.from_dict(config_data.get("reference_rules"))
    ref_time, ref_imageslen = estimate_reference_analysis_time(config_data['reference_folder'])
    image_time, imageslen = estimate_image_analysis_time(config_data['input_folder'])
    video_time, frameslen = estimate_video_analysis_time(
        config_data['input_folder'],
        int(config_data.get('frame_interval', 30)),
    )
    total_est = ref_time + image_time + video_time

    print("\n[SUMMARY] Estimated time:")
    print(f" - Reference Faces: ~{int(ref_time)} seconds ({ref_imageslen} images)")
    print(f" - Images: ~{int(image_time)} seconds ({imageslen} images)")
    print(f" - Videos: ~{int(video_time)} seconds ({frameslen} frames)")
    print(f" - TOTAL: ~{int(total_est)} seconds\n")

    confirm_or_abort(total_est)

    people_encodings, _, offset = load_reference_people(
        config_data['reference_folder'],
        rules=rules,
        log_callback=print,
        total_global_steps=max(1, ref_imageslen + imageslen + frameslen),
    )
    if not people_encodings:
        print("[ERROR] No valid reference faces found.")
        sys.exit(1)

    main_with_progress(
        config_data,
        message_callback=print,
        reference_encodings=people_encodings,
        total_steps=max(1, ref_imageslen + imageslen + frameslen),
        current_global_step_offset=offset,
    )


if __name__ == '__main__':
    main()
