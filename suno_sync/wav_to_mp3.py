"""Convert a WAV file back to MP3 (libmp3lame), optionally copy ID3 tags, and measure quality loss."""
from __future__ import annotations

import argparse
import array
import json
import math
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
OUTPUT_DIR = ROOT / "data" / "mp3"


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


def wav_to_mp3(
    wav_path: str | Path,
    output_mp3: str | Path | None = None,
    *,
    bitrate: str = "320k",
    source_mp3: str | Path | None = None,
) -> Path:
    """Convert wav_path to MP3 using libmp3lame and optionally copy ID3 tags from source_mp3."""
    wav_path = Path(wav_path)
    if not wav_path.is_file():
        raise FileNotFoundError(f"WAV file not found: {wav_path}")

    if output_mp3 is None:
        OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
        out = OUTPUT_DIR / f"{wav_path.stem}.mp3"
    else:
        out = Path(output_mp3)
        out.parent.mkdir(parents=True, exist_ok=True)

    cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        str(wav_path),
        "-vn",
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
    # Coarse search (step 16), then fine search around best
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
    p = argparse.ArgumentParser(description="Convert WAV to MP3, optionally copy ID3 tags, and measure quality loss.")
    p.add_argument("wav", help="Input WAV file")
    p.add_argument("-o", "--output", help="Output MP3 path (default: data/mp3/<name>.mp3)")
    p.add_argument("-b", "--bitrate", default="320k", help="MP3 bitrate, e.g. 320k, 192k (default: 320k)")
    p.add_argument("--source-mp3", help="Original MP3 to copy ID3 tags from")
    p.add_argument("--compare", help="Original audio file to compare quality against")
    args = p.parse_args(argv)

    out = wav_to_mp3(args.wav, args.output, bitrate=args.bitrate, source_mp3=args.source_mp3)
    print(f"Wrote: {out}")

    if args.compare:
        print("\n--- Original MP3 vs 32-bit WAV ---")
        print(json.dumps(compare_audio(args.compare, args.wav), indent=2))
        print("\n--- Original MP3 vs Round-tripped MP3 ---")
        print(json.dumps(compare_audio(args.compare, out), indent=2))

    return 0


if __name__ == "__main__":
    sys.exit(main())
