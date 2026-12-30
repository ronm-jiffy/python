"""
MCP Server for Offline Face & Video Recognition

Exposes local offline face recognition capabilities as MCP tools so an AI assistant
can inspect reference quality, discover people, scan folders, and identify multiple
faces in images without uploading any photos to the cloud.

Usage:
    pip install mcp
    python mcp_server.py
"""

import os
import json
import yaml
from pathlib import Path
from typing import Dict, Any, Optional, List

try:
    from mcp.server.fastmcp import FastMCP
except ImportError as exc:
    raise SystemExit(
        "The 'mcp' package is required to run mcp_server.py.\n"
        "Install it with: pip install mcp"
    ) from exc

from reference_rules import ReferenceRules, analyze_reference_images
from backend import (
    load_config,
    discover_people,
    load_reference_people,
    identify_faces_in_image as _identify_faces_in_image,
    process_images,
    process_videos,
    estimate_reference_analysis_time,
    estimate_image_analysis_time,
    estimate_video_analysis_time,
    MATCH_THR_DEFAULT,
    MAYBE_THR_DEFAULT,
)

mcp = FastMCP("offline-face-recognition")


def _read_config(config_path: Optional[str] = None) -> Dict[str, Any]:
    path = load_config(config_path or "config.yaml")
    if not os.path.exists(path):
        return {}
    with open(path, "r", encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def _serialize_report(report: Dict[str, Any]) -> Dict[str, Any]:
    """Convert a report from analyze_reference_images into JSON-serializable data."""
    def _clean(items: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
        out = []
        for item in items:
            out.append({
                "file": str(item.get("image_file", "")),
                "name": Path(item["image_file"]).name if item.get("image_file") else "",
                "status": item.get("status"),
                "reason": item.get("reason"),
                "score": item.get("score"),
                "diversity": round(float(item["diversity"]), 4) if item.get("diversity") is not None else None,
                "metrics": item.get("metrics", {}),
            })
        return out

    return {
        "folder": report.get("folder"),
        "total_images": report.get("total_images", 0),
        "selected_count": len(report.get("selected", [])),
        "rejected_count": len(report.get("rejected", [])),
        "skipped_count": len(report.get("skipped", [])),
        "selected": _clean(report.get("selected", [])),
        "rejected": _clean(report.get("rejected", [])),
        "skipped": _clean(report.get("skipped", [])),
        "rules": report.get("rules", {}),
    }


@mcp.tool()
def get_config(config_path: str = "config.yaml") -> str:
    """Read the current YAML configuration file."""
    return json.dumps(_read_config(config_path), ensure_ascii=False, indent=2)


@mcp.tool()
def update_config(updates_json: str, config_path: str = "config.yaml") -> str:
    """
    Update keys in config.yaml using a JSON object string.
    Example: {"match_threshold": 0.38, "frame_interval": 15}
    """
    path = load_config(config_path)
    cfg = _read_config(config_path)
    updates = json.loads(updates_json)
    if not isinstance(updates, dict):
        return json.dumps({"error": "updates_json must be a JSON object"})
    cfg.update(updates)
    with open(path, "w", encoding="utf-8") as f:
        yaml.dump(cfg, f, allow_unicode=True, sort_keys=False)
    return json.dumps({"status": "updated", "path": path, "config": cfg}, ensure_ascii=False, indent=2)


@mcp.tool()
def get_reference_rules(config_path: str = "config.yaml") -> str:
    """Return the active reference image quality & diversity rules and guidelines."""
    cfg = _read_config(config_path)
    rules = ReferenceRules.from_dict(cfg.get("reference_rules"))
    return json.dumps({
        "rules": rules.to_dict(),
        "guidelines": rules.guidelines_text(),
    }, ensure_ascii=False, indent=2)


@mcp.tool()
def list_people(reference_folder: str = "", config_path: str = "config.yaml") -> str:
    """
    Discover people in the reference folder.
    Each subfolder is treated as a separate person; a flat folder is single-person mode.
    """
    cfg = _read_config(config_path)
    folder = reference_folder or cfg.get("reference_folder", "")
    people = discover_people(folder)
    return json.dumps({
        "reference_folder": folder,
        "mode": "multi-person" if len(people) > 1 else "single-person",
        "people": [{"name": name, "folder": str(path)} for name, path in people],
    }, ensure_ascii=False, indent=2)


@mcp.tool()
def analyze_references(reference_folder: str = "", config_path: str = "config.yaml") -> str:
    """
    Audit all candidate reference images against the defined quality & diversity rules.
    Returns selected, rejected, and skipped images with exact reasons and scores.
    """
    cfg = _read_config(config_path)
    folder = reference_folder or cfg.get("reference_folder", "")
    rules = ReferenceRules.from_dict(cfg.get("reference_rules"))
    people = discover_people(folder)
    if not people:
        return json.dumps({"error": f"No reference images found in {folder}"}, ensure_ascii=False)

    results = {}
    for person_name, person_folder in people:
        report = analyze_reference_images(str(person_folder), rules=rules)
        results[person_name] = _serialize_report(report)

    return json.dumps(results, ensure_ascii=False, indent=2)


@mcp.tool()
def estimate_scan_time(
    input_folder: str = "",
    reference_folder: str = "",
    frame_interval: int = 0,
    config_path: str = "config.yaml",
) -> str:
    """Estimate processing time and count files before running a scan."""
    cfg = _read_config(config_path)
    in_dir = input_folder or cfg.get("input_folder", "")
    ref_dir = reference_folder or cfg.get("reference_folder", "")
    interval = frame_interval or int(cfg.get("frame_interval", 30))

    ref_s, ref_n = estimate_reference_analysis_time(ref_dir)
    img_s, img_n = estimate_image_analysis_time(in_dir)
    vid_s, vid_frames = estimate_video_analysis_time(in_dir, interval)

    return json.dumps({
        "reference_images": {"count": ref_n, "estimated_seconds": round(ref_s, 1)},
        "images": {"count": img_n, "estimated_seconds": round(img_s, 1)},
        "videos": {"frames_to_check": vid_frames, "estimated_seconds": round(vid_s, 1)},
        "total_estimated_seconds": round(ref_s + img_s + vid_s, 1),
    }, ensure_ascii=False, indent=2)


@mcp.tool()
def identify_faces_in_image(
    image_path: str,
    reference_folder: str = "",
    match_threshold: float = 0.0,
    maybe_threshold: float = 0.0,
    config_path: str = "config.yaml",
) -> str:
    """
    Detect all faces in a single image and identify which known people appear in it.
    """
    cfg = _read_config(config_path)
    ref_dir = reference_folder or cfg.get("reference_folder", "")
    rules = ReferenceRules.from_dict(cfg.get("reference_rules"))
    m_thr = match_threshold or float(cfg.get("match_threshold", MATCH_THR_DEFAULT))
    mb_thr = maybe_threshold or float(cfg.get("maybe_threshold", MAYBE_THR_DEFAULT))

    people_encodings, _, _ = load_reference_people(ref_dir, rules=rules)
    if not people_encodings:
        return json.dumps({"error": f"No valid reference faces loaded from {ref_dir}"}, ensure_ascii=False)

    result = _identify_faces_in_image(image_path, people_encodings, match_threshold=m_thr, maybe_threshold=mb_thr)
    return json.dumps(result, ensure_ascii=False, indent=2)


@mcp.tool()
def scan_images(
    input_folder: str = "",
    reference_folder: str = "",
    match_folder: str = "",
    maybe_folder: str = "",
    match_threshold: float = 0.0,
    maybe_threshold: float = 0.0,
    config_path: str = "config.yaml",
) -> str:
    """
    Scan all images in input_folder offline, matching single or multiple people,
    and copy matches into match_folder / maybe_folder (with per-person subfolders
    and _multi_match when 2+ people appear together).
    """
    cfg = _read_config(config_path)
    run_cfg = dict(cfg)
    if input_folder:
        run_cfg["input_folder"] = input_folder
    if reference_folder:
        run_cfg["reference_folder"] = reference_folder
    if match_folder:
        run_cfg["match_folder"] = match_folder
    if maybe_folder:
        run_cfg["maybe_folder"] = maybe_folder
    if match_threshold:
        run_cfg["match_threshold"] = match_threshold
    if maybe_threshold:
        run_cfg["maybe_threshold"] = maybe_threshold

    rules = ReferenceRules.from_dict(run_cfg.get("reference_rules"))
    logs: List[str] = []

    people_encodings, _, offset = load_reference_people(
        run_cfg["reference_folder"], rules=rules, log_callback=logs.append
    )
    if not people_encodings:
        return json.dumps({"error": "No valid reference faces found", "logs": logs}, ensure_ascii=False, indent=2)

    process_images(
        run_cfg,
        people_encodings,
        message_callback=logs.append,
        current_global_step_offset=offset,
        total_global_steps=max(1, offset + 1),
    )

    return json.dumps({
        "status": "completed",
        "people": list(people_encodings.keys()),
        "logs": logs[-100:],  # Cap returned log lines
    }, ensure_ascii=False, indent=2)


@mcp.tool()
def scan_videos(
    input_folder: str = "",
    reference_folder: str = "",
    video_match_folder: str = "",
    match_threshold: float = 0.0,
    frame_interval: int = 0,
    config_path: str = "config.yaml",
) -> str:
    """
    Scan all videos in input_folder offline and copy videos containing matching people.
    """
    cfg = _read_config(config_path)
    run_cfg = dict(cfg)
    if input_folder:
        run_cfg["input_folder"] = input_folder
    if reference_folder:
        run_cfg["reference_folder"] = reference_folder
    if video_match_folder:
        run_cfg["video_match_folder"] = video_match_folder
    if match_threshold:
        run_cfg["match_threshold"] = match_threshold
    if frame_interval:
        run_cfg["frame_interval"] = frame_interval

    rules = ReferenceRules.from_dict(run_cfg.get("reference_rules"))
    logs: List[str] = []

    people_encodings, _, offset = load_reference_people(
        run_cfg["reference_folder"], rules=rules, log_callback=logs.append
    )
    if not people_encodings:
        return json.dumps({"error": "No valid reference faces found", "logs": logs}, ensure_ascii=False, indent=2)

    process_videos(
        run_cfg,
        people_encodings,
        message_callback=logs.append,
        current_global_step_offset=offset,
        total_global_steps=max(1, offset + 1),
    )

    return json.dumps({
        "status": "completed",
        "people": list(people_encodings.keys()),
        "logs": logs[-100:],
    }, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    mcp.run()
