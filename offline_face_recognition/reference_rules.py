"""
Reference Image Rules & Quality Analyzer

Defines configurable quality and diversity rules for reference face images,
plus helpers to score, validate, and report why each candidate reference image
was accepted or rejected.
"""

from dataclasses import dataclass, field, asdict
from pathlib import Path
from typing import Dict, List, Optional, Tuple, Any
import math
import cv2
import numpy as np
import face_recognition
from sklearn.metrics.pairwise import cosine_distances

# Supported image formats (including .webp commonly sent via WhatsApp)
REFERENCE_IMAGE_EXTENSIONS = ('.jpg', '.jpeg', '.png', '.bmp', '.tiff', '.webp')


@dataclass
class ReferenceRules:
    """Configurable rules for validating and selecting reference face images."""
    min_face_size_px: int = 10000          # Minimum bounding-box area (w * h in pixels)
    min_face_dim_px: int = 80              # Minimum face width and height in pixels
    min_sharpness: float = 50.0            # Minimum Laplacian variance on face region
    min_brightness: float = 65.0           # Minimum mean grayscale brightness (0-255) on face region
    max_brightness: float = 200.0          # Maximum mean grayscale brightness (0-255) on face region
    max_head_tilt_deg: float = 25.0        # Maximum eye-line tilt angle in degrees
    max_yaw_asymmetry: float = 0.45        # Max nose-to-eye horizontal asymmetry (0=frontal, 1=profile)
    require_single_face: bool = True       # Require exactly 1 face in a reference image
    duplicate_threshold: float = 0.015     # Cosine distance below which two refs are near-duplicates
    diversity_threshold: float = 0.04      # Min cosine distance to include extra diverse refs
    top_n: int = 5                         # Number of top-quality baseline references to keep
    max_references: int = 12               # Hard cap on total references per person (0 = unlimited)

    @classmethod
    def from_dict(cls, data: Optional[Dict[str, Any]]) -> "ReferenceRules":
        if not data:
            return cls()
        valid_fields = {f.name for f in cls.__dataclass_fields__.values()}
        filtered = {k: v for k, v in data.items() if k in valid_fields and v is not None}
        return cls(**filtered)

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)

    def guidelines_text(self) -> str:
        """Human-readable guidelines explaining what makes a good reference photo."""
        return (
            "Reference Image Rules & Guidelines:\n"
            f"- Single clear face per photo (require_single_face={self.require_single_face})\n"
            f"- Minimum face area: {self.min_face_size_px} px^2 and min side {self.min_face_dim_px} px\n"
            f"- Sharp and in focus (Laplacian variance >= {self.min_sharpness})\n"
            f"- Well-lit face region (brightness {self.min_brightness}-{self.max_brightness} / 255)\n"
            f"- Mostly frontal pose (head tilt <= {self.max_head_tilt_deg} deg, "
            f"yaw asymmetry <= {self.max_yaw_asymmetry})\n"
            f"- Avoid near-duplicates (cosine distance >= {self.duplicate_threshold})\n"
            f"- Include diverse angles, expressions, and lighting (top_n={self.top_n}, "
            f"diversity_threshold={self.diversity_threshold}, max={self.max_references})"
        )


def _compute_pose_metrics(landmarks: Dict[str, List[Tuple[int, int]]]) -> Tuple[Optional[float], Optional[float]]:
    """
    Estimate head tilt (roll in degrees) and horizontal yaw asymmetry from facial landmarks.
    Returns (tilt_deg, yaw_asymmetry). Both may be None if landmarks are unavailable.
    """
    left_eye = landmarks.get("left_eye")
    right_eye = landmarks.get("right_eye")
    nose_tip = landmarks.get("nose_tip")

    if not left_eye or not right_eye:
        return None, None

    left_center = np.mean(left_eye, axis=0)
    right_center = np.mean(right_eye, axis=0)
    dx = right_center[0] - left_center[0]
    dy = right_center[1] - left_center[1]
    tilt_deg = abs(math.degrees(math.atan2(dy, dx))) if dx != 0 else 90.0

    yaw_asymmetry = None
    if nose_tip:
        nose_center = np.mean(nose_tip, axis=0)
        d_left = abs(nose_center[0] - left_center[0])
        d_right = abs(right_center[0] - nose_center[0])
        total = d_left + d_right
        if total > 1e-6:
            yaw_asymmetry = abs(d_left - d_right) / total

    return float(tilt_deg), float(yaw_asymmetry) if yaw_asymmetry is not None else None


def select_diverse_references(
    scored_faces: List[Dict[str, Any]],
    rules: ReferenceRules,
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """
    Select top-quality and diverse references while removing near-duplicates.

    Uses greedy farthest-point selection after picking the highest-quality face:
    1. Filter out near-duplicates (cosine distance < duplicate_threshold to an already kept face).
    2. Always keep up to `top_n` highest-quality unique faces.
    3. Add additional faces whose minimum distance to the already-selected set exceeds
       `diversity_threshold`, up to `max_references`.

    Returns:
        (selected_faces, skipped_faces)
    """
    if not scored_faces:
        return [], []

    sorted_faces = sorted(scored_faces, key=lambda x: x["score"], reverse=True)
    encodings = np.array([x["encoding"] for x in sorted_faces])
    dist_matrix = cosine_distances(encodings)

    selected_indices: List[int] = []
    skipped: List[Dict[str, Any]] = []

    for i, face in enumerate(sorted_faces):
        if rules.max_references > 0 and len(selected_indices) >= rules.max_references:
            face["status"] = "skipped"
            face["reason"] = f"Exceeded max_references ({rules.max_references})"
            face["diversity"] = float(np.min(dist_matrix[i, selected_indices])) if selected_indices else 0.0
            skipped.append(face)
            continue

        if not selected_indices:
            face["diversity"] = 0.0
            face["status"] = "selected"
            face["reason"] = "Top quality baseline"
            selected_indices.append(i)
            continue

        min_dist = float(np.min(dist_matrix[i, selected_indices]))
        face["diversity"] = min_dist

        if min_dist < rules.duplicate_threshold:
            face["status"] = "skipped"
            face["reason"] = f"Near-duplicate of selected reference (dist={min_dist:.3f} < {rules.duplicate_threshold})"
            skipped.append(face)
            continue

        if len(selected_indices) < rules.top_n:
            face["status"] = "selected"
            face["reason"] = "Top quality baseline"
            selected_indices.append(i)
        elif min_dist >= rules.diversity_threshold:
            face["status"] = "selected"
            face["reason"] = f"Added for diversity (min_dist={min_dist:.3f})"
            selected_indices.append(i)
        else:
            face["status"] = "skipped"
            face["reason"] = f"Insufficient diversity (min_dist={min_dist:.3f} < {rules.diversity_threshold})"
            skipped.append(face)

    selected = [sorted_faces[i] for i in selected_indices]
    return selected, skipped


def analyze_reference_images(
    folder: str,
    rules: Optional[ReferenceRules] = None,
    log_callback=None,
    progress_callback=None,
    current_global_step_offset: int = 0,
    total_global_steps: int = 1,
) -> Dict[str, Any]:
    """
    Validate, score, and select reference images from a single folder.

    Returns a report dict:
        {
            "folder": str,
            "total_images": int,
            "selected": List[Dict],   # contains 'encoding', 'score', 'metrics', etc.
            "rejected": List[Dict],   # failed quality checks
            "skipped": List[Dict],    # passed quality but skipped for duplicate/diversity/cap
            "rules": Dict,
            "step_offset": int,
        }
    """
    rules = rules or ReferenceRules()
    folder_path = Path(folder)
    image_paths = [
        p for p in folder_path.rglob("*")
        if p.is_file() and p.suffix.lower() in REFERENCE_IMAGE_EXTENSIONS
    ] if folder_path.exists() else []

    total = len(image_paths)
    safe_total_steps = max(total_global_steps, 1)
    candidates: List[Dict[str, Any]] = []
    rejected: List[Dict[str, Any]] = []

    if not image_paths:
        if log_callback:
            log_callback(f"[ERR] No reference images found in {folder}")
        return {
            "folder": str(folder),
            "total_images": 0,
            "selected": [],
            "rejected": [],
            "skipped": [],
            "rules": rules.to_dict(),
            "step_offset": current_global_step_offset,
        }

    if log_callback:
        log_callback(f"[INFO] Analyzing {total} reference image(s) in {folder_path.name}...")

    for idx, image_file in enumerate(image_paths, start=1):
        name = image_file.name
        try:
            image = face_recognition.load_image_file(image_file)
            boxes = face_recognition.face_locations(image)
        except Exception as e:
            rejected.append({"image_file": image_file, "status": "rejected", "reason": f"Failed to load image: {e}", "metrics": {}})
            if log_callback:
                log_callback(f"[NOTICE] Skipping {name} — failed to load: {e}")
            if progress_callback:
                progress_callback(min(100, int(((current_global_step_offset + idx) / safe_total_steps) * 100)))
            continue

        if progress_callback:
            progress_callback(min(100, int(((current_global_step_offset + idx) / safe_total_steps) * 100)))

        if rules.require_single_face and len(boxes) != 1:
            reason = f"Found {len(boxes)} faces (expected 1)"
            rejected.append({"image_file": image_file, "status": "rejected", "reason": reason, "metrics": {"face_count": len(boxes)}})
            if log_callback:
                log_callback(f"[NOTICE] Skipping {name} — {reason}")
            continue
        elif len(boxes) == 0:
            reason = "No faces detected"
            rejected.append({"image_file": image_file, "status": "rejected", "reason": reason, "metrics": {"face_count": 0}})
            if log_callback:
                log_callback(f"[NOTICE] Skipping {name} — {reason}")
            continue

        # If require_single_face is False and multiple faces exist, pick the largest one
        box = max(boxes, key=lambda b: (b[2] - b[0]) * (b[1] - b[3]))
        top, right, bottom, left = box
        face_w = max(0, right - left)
        face_h = max(0, bottom - top)
        face_size = face_w * face_h
        face_region = image[top:bottom, left:right]

        if face_region.size == 0 or face_size < rules.min_face_size_px or min(face_w, face_h) < rules.min_face_dim_px:
            reason = f"Face too small ({face_w}x{face_h}={face_size}px, min {rules.min_face_dim_px}px / {rules.min_face_size_px}px^2)"
            rejected.append({"image_file": image_file, "status": "rejected", "reason": reason, "metrics": {"face_size": face_size, "face_w": face_w, "face_h": face_h}})
            if log_callback:
                log_callback(f"[NOTICE] Skipping {name} — {reason}")
            continue

        # Compute brightness on the FACE region (not the whole background!)
        gray_face = cv2.cvtColor(face_region, cv2.COLOR_RGB2GRAY)
        brightness = float(gray_face.mean())
        if brightness < rules.min_brightness or brightness > rules.max_brightness:
            reason = f"Face brightness {brightness:.1f} out of range [{rules.min_brightness}, {rules.max_brightness}]"
            rejected.append({"image_file": image_file, "status": "rejected", "reason": reason, "metrics": {"brightness": brightness, "face_size": face_size}})
            if log_callback:
                log_callback(f"[NOTICE] Skipping {name} — {reason}")
            continue

        # Sharpness on the face region
        sharpness = float(cv2.Laplacian(gray_face, cv2.CV_64F).var())
        if sharpness < rules.min_sharpness:
            reason = f"Too blurry (sharpness={sharpness:.1f} < {rules.min_sharpness})"
            rejected.append({"image_file": image_file, "status": "rejected", "reason": reason, "metrics": {"sharpness": sharpness, "brightness": brightness, "face_size": face_size}})
            if log_callback:
                log_callback(f"[NOTICE] Skipping {name} — {reason}")
            continue

        # Pose estimation via landmarks (optional soft/hard check)
        landmarks_list = face_recognition.face_landmarks(image, face_locations=[box])
        tilt_deg, yaw_asymmetry = _compute_pose_metrics(landmarks_list[0]) if landmarks_list else (None, None)

        if tilt_deg is not None and tilt_deg > rules.max_head_tilt_deg:
            reason = f"Head tilted too much ({tilt_deg:.1f} deg > {rules.max_head_tilt_deg} deg)"
            rejected.append({"image_file": image_file, "status": "rejected", "reason": reason, "metrics": {"tilt_deg": tilt_deg, "sharpness": sharpness, "brightness": brightness}})
            if log_callback:
                log_callback(f"[NOTICE] Skipping {name} — {reason}")
            continue

        if yaw_asymmetry is not None and yaw_asymmetry > rules.max_yaw_asymmetry:
            reason = f"Face turned too far sideways (yaw_asymmetry={yaw_asymmetry:.2f} > {rules.max_yaw_asymmetry})"
            rejected.append({"image_file": image_file, "status": "rejected", "reason": reason, "metrics": {"yaw_asymmetry": yaw_asymmetry, "tilt_deg": tilt_deg, "sharpness": sharpness}})
            if log_callback:
                log_callback(f"[NOTICE] Skipping {name} — {reason}")
            continue

        encodings = face_recognition.face_encodings(image, known_face_locations=[box])
        if not encodings:
            reason = "Face encoding failed"
            rejected.append({"image_file": image_file, "status": "rejected", "reason": reason, "metrics": {}})
            if log_callback:
                log_callback(f"[NOTICE] Skipping {name} — {reason}")
            continue

        candidates.append({
            "image_file": image_file,
            "encoding": encodings[0],
            "metrics": {
                "face_size": face_size,
                "face_w": face_w,
                "face_h": face_h,
                "brightness": round(brightness, 1),
                "sharpness": round(sharpness, 1),
                "tilt_deg": round(tilt_deg, 1) if tilt_deg is not None else None,
                "yaw_asymmetry": round(yaw_asymmetry, 3) if yaw_asymmetry is not None else None,
            },
        })

    if not candidates:
        if log_callback:
            log_callback(f"[ERROR] No valid reference faces found in {folder_path.name}")
        return {
            "folder": str(folder),
            "total_images": total,
            "selected": [],
            "rejected": rejected,
            "skipped": [],
            "rules": rules.to_dict(),
            "step_offset": current_global_step_offset + total,
        }

    # Normalize face sizes ONLY across valid candidates (fixes bug in original code)
    max_face_size = max(c["metrics"]["face_size"] for c in candidates) or 1.0
    for c in candidates:
        size_norm = c["metrics"]["face_size"] / max_face_size
        sharpness = c["metrics"]["sharpness"]
        # Gentle bonus for frontal faces and neutral brightness (~128)
        pose_bonus = 1.0
        if c["metrics"]["yaw_asymmetry"] is not None:
            pose_bonus += 0.2 * (1.0 - min(1.0, c["metrics"]["yaw_asymmetry"]))
        if c["metrics"]["tilt_deg"] is not None:
            pose_bonus += 0.1 * (1.0 - min(1.0, c["metrics"]["tilt_deg"] / 45.0))
        c["score"] = round(sharpness * (1.0 + 0.6 * size_norm) * pose_bonus, 2)

    selected, skipped = select_diverse_references(candidates, rules)

    if log_callback:
        log_callback(f"[INFO] Selected {len(selected)} reference face(s) for {folder_path.name}:")
        for face in selected:
            log_callback(
                f" - {face['image_file'].name} (score={face['score']:.1f}, "
                f"diversity={face['diversity']:.3f}, {face['reason']})"
            )
        log_callback(f"[INFO] Rejected: {len(rejected)}, Skipped (dup/div/cap): {len(skipped)}")

    return {
        "folder": str(folder),
        "total_images": total,
        "selected": selected,
        "rejected": rejected,
        "skipped": skipped,
        "rules": rules.to_dict(),
        "step_offset": current_global_step_offset + total,
    }
