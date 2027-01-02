"""Convert a WAV file back to MP3 (libmp3lame), optionally trim silence to exact track length,
copy ID3 tags, and measure quality loss."""
from __future__ import annotations

import argparse
import array
import json
import math
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
OUTPUT_DIR = Path(os.environ.get("DATA_DIR", ROOT / "data")) / "mp3"


def ffprobe_info(path: Path) -> dict:
    raw = subprocess.check_output(
        [
            "ffprobe",
            "-hide_banner",
            "-v",
            "error",
            "-show_entries",
            "format=duration,size,bit_rate:stream=codec_name,sample_rate,channels",
            "-of",
            "json",
            str(path),
        ],
        text=True,
    )
    data = json.loads(raw)
    fmt = data.get("format", {})
    stream = next((s for s in data.get("streams", []) if s.get("codec_name") != "mjpeg"), {})
    return {
        "codec": stream.get("codec_name", "?"),
        "sample_rate": int(stream.get("sample_rate") or 0),
        "channels": int(stream.get("channels") or 0),
        "duration_s": float(fmt.get("duration") or 0.0),
        "size_bytes": int(fmt.get("size") or 0),
        "bit_rate_kbps": round(int(fmt.get("bit_rate") or 0) / 1000.0, 1),
    }


def copy_id3_tags(source_mp3: Path, target_mp3: Path) -> None:
    """Copy all ID3 tags (including lyrics and cover art) from source_mp3 to target_mp3."""
    from mutagen.id3 import ID3, ID3NoHeaderError

    try:
        src = ID3(str(source_mp3))
    except ID3NoHeaderError:
        return

    try:
        dst = ID3(str(target_mp3))
    except ID3NoHeaderError:
        dst = ID3()

    dst.clear()
    for key, frame in src.items():
        dst.add(frame)
    dst.save(str(target_mp3), v2_version=3)


def _trim_filter(threshold_db: float, target_duration: float | None) -> tuple[str, list[str]]:
    """Build ffmpeg -af filter and extra args for dynamic silence trimming.

    When target_duration is set: trims leading silence dynamically, pads if needed,
    and cuts to the exact target_duration (preserving natural fade-outs).
    When target_duration is None: trims both leading and trailing silence.
    """
    lead = f"silenceremove=start_periods=1:start_duration=0:start_threshold={threshold_db}dB"
    if target_duration is not None and target_duration > 0:
        return f"{lead},apad", ["-t", f"{target_duration:.6f}"]
    return f"{lead},areverse,{lead},areverse", []


def trim_wav(
    wav_path: str | Path,
    output_wav: str | Path | None = None,
    *,
    threshold_db: float = -60.0,
    target_duration: float | None = None,
) -> Path:
    """Trim leading (and optionally trailing) silence from a WAV file dynamically."""
    src = Path(wav_path)
    if not src.is_file():
        raise FileNotFoundError(f"WAV file not found: {src}")

    in_place = output_wav is None or Path(output_wav).resolve() == src.resolve()
    dst = src.with_suffix(".trimmed.wav") if in_place else Path(output_wav)
    dst.parent.mkdir(parents=True, exist_ok=True)

    af, extra = _trim_filter(threshold_db, target_duration)
    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(src),
        "-vn",
        "-af",
        af,
        *extra,
        "-c:a",
        "pcm_f32le",
        str(dst),
    ]
    subprocess.run(cmd, check=True)
    if in_place:
        dst.replace(src)
        return src
    return dst


def _lookup_suno_duration(song_name: str) -> float | None:
    """Look up a track's exact duration (seconds) from local data/songs or Suno's API."""
    if not song_name:
        return None
    try:
        if str(ROOT) not in sys.path:
            sys.path.insert(0, str(ROOT))
        import local_run

        local_run.setup_env()
        from app import player
        from app.config import Config
        from app.suno_client import SunoClient

        cfg = Config()
        local_items = player._local_items(cfg, song_name, "first")
        if local_items and local_items[0][2]:
            return float(local_items[0][2])

        clips = player.choose(list(SunoClient(cfg).iter_my_clips()), song_name, "first")
        if clips and clips[0].duration:
            return float(clips[0].duration)
    except Exception:
        return None
    return None


def wav_to_mp3(
    wav_path: str | Path,
    output_mp3: str | Path | None = None,
    *,
    bitrate: str = "320k",
    source_mp3: str | Path | None = None,
    trim_silence: bool = False,
    threshold_db: float = -60.0,
    target_duration: float | None = None,
    song_name: str | None = None,
) -> Path:
    """Convert wav_path to MP3 using libmp3lame, optionally trimming silence to exact target_duration."""
    wav_path = Path(wav_path)
    if not wav_path.is_file():
        raise FileNotFoundError(f"WAV file not found: {wav_path}")

    if output_mp3 is None:
        OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        out = OUTPUT_DIR / f"{wav_path.stem}.mp3"
    else:
        out = Path(output_mp3)
        out.parent.mkdir(parents=True, exist_ok=True)

    if target_duration is None and trim_silence:
        if source_mp3 is not None:
            target_duration = ffprobe_info(Path(source_mp3))["duration_s"] or None
        if target_duration is None:
            target_duration = _lookup_suno_duration(song_name or wav_path.stem)

    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(wav_path),
        "-vn",
    ]
    if trim_silence:
        af, extra = _trim_filter(threshold_db, target_duration)
        cmd += ["-af", af, *extra]
    elif target_duration is not None and target_duration > 0:
        cmd += ["-t", f"{target_duration:.6f}"]

    cmd += [
        "-c:a",
        "libmp3lame",
        "-b:a",
        bitrate,
        str(out),
    ]
    subprocess.run(cmd, check=True)

    if source_mp3 is not None:
        copy_id3_tags(Path(source_mp3), out)

    return out


def _decode_f32_mono(path: Path, sample_rate: int = 48000, max_seconds: int | None = None) -> array.array:
    """Decode audio to 32-bit float mono PCM via ffmpeg for waveform comparison."""
    cmd = ["ffmpeg", "-hide_banner", "-loglevel", "error", "-i", str(path)]
    if max_seconds is not None:
        cmd += ["-t", str(max_seconds)]
    cmd += ["-vn", "-ac", "1", "-ar", str(sample_rate), "-f", "f32le", "pipe:1"]
    raw = subprocess.check_output(cmd)
    samples = array.array("f")
    samples.frombytes(raw)
    return samples


def _find_best_lag(ref: array.array, test: array.array, max_lag: int = 2400) -> int:
    """Find sample lag (test shifted relative to ref) maximizing correlation on a mid-track window."""
    n = min(len(ref), len(test))
    start = min(max(n // 4, max_lag), max(0, n - max_lag - 8000))
    window = min(8000, n - start - max_lag)
    if window <= 100:
        return 0

    best_lag = 0
    best_score = -1e30
    for lag in range(-max_lag, max_lag + 1, 16):
        s = 0.0
        for i in range(0, window, 4):
            s += ref[start + i] * test[start + i + lag]
        if s > best_score:
            best_score = s
            best_lag = lag

    coarse = best_lag
    best_score = -1e30
    for lag in range(max(-max_lag, coarse - 24), min(max_lag, coarse + 24) + 1):
        s = 0.0
        for i in range(0, window, 2):
            s += ref[start + i] * test[start + i + lag]
        if s > best_score:
            best_score = s
            best_lag = lag

    return best_lag


def compare_audio(original_path: str | Path, candidate_path: str | Path) -> dict:
    """Compare two audio files in 32-bit float PCM after compensating for encoder delay."""
    orig_p = Path(original_path)
    cand_p = Path(candidate_path)

    ref = _decode_f32_mono(orig_p)
    test = _decode_f32_mono(cand_p)
    lag = _find_best_lag(ref, test)

    if lag >= 0:
        r_start, t_start = 0, lag
    else:
        r_start, t_start = -lag, 0
    length = min(len(ref) - r_start, len(test) - t_start)

    sig_sq = 0.0
    err_sq = 0.0
    max_err = 0.0
    for i in range(length):
        r = ref[r_start + i]
        t = test[t_start + i]
        d = abs(r - t)
        sig_sq += r * r
        err_sq += d * d
        if d > max_err:
            max_err = d

    rms_sig = math.sqrt(sig_sq / length) if length else 0.0
    rms_err = math.sqrt(err_sq / length) if length else 0.0
    snr_db = 20.0 * math.log10(rms_sig / rms_err) if rms_err > 0 and rms_sig > 0 else float("inf")
    rms_err_dbfs = 20.0 * math.log10(rms_err) if rms_err > 0 else float("-inf")

    return {
        "original": ffprobe_info(orig_p),
        "candidate": ffprobe_info(cand_p),
        "lag_samples": lag,
        "lag_ms": round(lag / 48.0, 2),
        "compared_samples": length,
        "snr_db": round(snr_db, 2),
        "rms_error_dbfs": round(rms_err_dbfs, 2),
        "max_sample_error": round(max_err, 6),
    }


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(
        description="Convert WAV to MP3, optionally trim silence to exact track length, copy ID3 tags, and measure quality."
    )
    p.add_argument("wav", help="Input WAV file")
    p.add_argument("-o", "--output", help="Output MP3 path (default: data/mp3/<name>.mp3)")
    p.add_argument("-b", "--bitrate", default="320k", help="MP3 bitrate, e.g. 320k, 192k (default: 320k)")
    p.add_argument("--source-mp3", help="Original MP3 to copy ID3 tags (and duration when --trim-silence is set) from")
    p.add_argument("--trim-silence", action="store_true", help="Dynamically trim leading silence and match exact Suno track duration")
    p.add_argument("--threshold-db", type=float, default=-60.0, help="Silence threshold in dB (default: -60.0)")
    p.add_argument("--duration", type=float, default=None, help="Exact target duration in seconds (default: auto from Suno metadata)")
    p.add_argument("--song-name", default=None, help="Song title for Suno duration lookup (default: WAV filename)")
    p.add_argument("--compare", help="Original audio file to compare quality against")
    args = p.parse_args(argv)

    out = wav_to_mp3(
        args.wav,
        args.output,
        bitrate=args.bitrate,
        source_mp3=args.source_mp3,
        trim_silence=args.trim_silence,
        threshold_db=args.threshold_db,
        target_duration=args.duration,
        song_name=args.song_name,
    )
    print(f"Wrote: {out}  ({ffprobe_info(out)['duration_s']:.3f}s)")

    if args.compare:
        print("\n--- Original MP3 vs WAV ---")
        print(json.dumps(compare_audio(args.compare, args.wav), indent=2))
        print("\n--- Original MP3 vs Output MP3 ---")
        print(json.dumps(compare_audio(args.compare, out), indent=2))

    return 0


if __name__ == "__main__":
    sys.exit(main())
