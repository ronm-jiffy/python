"""
Extract and optimize sprite assets from docs/references/ into public/assets/.
Uses border flood-fill background removal so white buildings/knights preserve
all interior white pixels, plus exact pointy-top hex clipping for terrain tiles.
"""
from collections import deque
from pathlib import Path
import math
import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parent.parent
REF_DIR = ROOT / "docs" / "references"
OUT_DIR = ROOT / "public" / "assets"


def ensure_dirs():
    for sub in ("tiles", "pieces", "board"):
        (OUT_DIR / sub).mkdir(parents=True, exist_ok=True)
    (ROOT / "public" / "icons").mkdir(parents=True, exist_ok=True)


def is_bg_pixel(rgb: np.ndarray) -> np.ndarray:
    """Detect cream paper background (around RGB 246, 239, 224) and its subtle grid dots."""
    r = rgb[..., 0].astype(np.int16)
    g = rgb[..., 1].astype(np.int16)
    b = rgb[..., 2].astype(np.int16)
    # Warm off-white cream paper and faint warm dots
    # Cream paper has R>=220, G>=212, B>=195, and warm tint R>=G>=B
    cream = (
        (r >= 218) & (g >= 208) & (b >= 188)
        & ((r - b) <= 36) & ((r - b) >= 6)
        & ((r - g) <= 20) & ((r - g) >= -4)
    )
    return cream


def remove_bg_floodfill(crop: Image.Image) -> Image.Image:
    """Flood-fill from all border pixels to remove cream background while keeping white interiors."""
    rgba = crop.convert("RGBA")
    arr = np.array(rgba)
    h, w = arr.shape[:2]
    bg_cand = is_bg_pixel(arr[..., :3])

    visited = np.zeros((h, w), dtype=bool)
    q = deque()

    # Seed from all four borders where pixel looks like background
    for x in range(w):
        for y in (0, h - 1):
            if bg_cand[y, x] and not visited[y, x]:
                visited[y, x] = True
                q.append((y, x))
    for y in range(h):
        for x in (0, w - 1):
            if bg_cand[y, x] and not visited[y, x]:
                visited[y, x] = True
                q.append((y, x))

    # Also allow crossing faint gray/beige dots embedded inside the background
    r = arr[..., 0].astype(np.int16)
    g = arr[..., 1].astype(np.int16)
    b = arr[..., 2].astype(np.int16)
    soft_bg = (
        (r >= 195) & (g >= 186) & (b >= 168)
        & ((r - b) <= 38) & ((r - b) >= 4)
        & (np.abs(r - g) <= 20)
    )

    while q:
        cy, cx = q.popleft()
        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            ny, nx = cy + dy, cx + dx
            if 0 <= ny < h and 0 <= nx < w and not visited[ny, nx]:
                if soft_bg[ny, nx]:
                    visited[ny, nx] = True
                    q.append((ny, nx))

    alpha = np.where(visited, 0, 255).astype(np.uint8)

    # Anti-alias 1px fringe adjacent to background where color is close to cream
    # Slightly soften alpha edges on pixels touching transparent background
    bg_pad = np.pad(visited, 1, mode="constant", constant_values=True)
    touching_bg = (
        bg_pad[:-2, 1:-1] | bg_pad[2:, 1:-1] | bg_pad[1:-1, :-2] | bg_pad[1:-1, 2:]
    ) & (~visited)
    dist_cream = np.sqrt(
        (r - 245.0) ** 2 + (g - 238.0) ** 2 + (b - 223.0) ** 2
    )
    fringe = touching_bg & (dist_cream < 75)
    alpha[fringe] = np.clip((dist_cream[fringe] / 75.0) * 255, 0, 255).astype(np.uint8)

    arr[..., 3] = alpha
    out = Image.fromarray(arr, "RGBA")
    bbox = out.getbbox()
    if bbox:
        pad = 2
        x0 = max(0, bbox[0] - pad)
        y0 = max(0, bbox[1] - pad)
        x1 = min(w, bbox[2] + pad)
        y1 = min(h, bbox[3] + pad)
        out = out.crop((x0, y0, x1, y1))
    return out


def extract_hex_tile(sheet: Image.Image, box: tuple[int, int, int, int]) -> Image.Image:
    """Crop hex tile and clip cleanly with a pointy-top hexagon mask."""
    x0, y0, x1, y1 = box
    crop = sheet.crop((x0, y0, x1, y1)).convert("RGBA")
    w, h = crop.size
    # Pointy-top hexagon vertices inset slightly (1.5px) to avoid cream fringe
    cx, cy = w / 2.0, h / 2.0
    rx = w / 2.0 - 1.5
    ry = h / 2.0 - 1.5
    pts = [
        (cx, cy - ry),
        (cx + rx, cy - ry * 0.5),
        (cx + rx, cy + ry * 0.5),
        (cx, cy + ry),
        (cx - rx, cy + ry * 0.5),
        (cx - rx, cy - ry * 0.5),
    ]
    # Draw supersampled mask (4x) for crisp anti-aliased edges
    scale = 4
    mask_hi = Image.new("L", (w * scale, h * scale), 0)
    draw = ImageDraw.Draw(mask_hi)
    draw.polygon([(px * scale, py * scale) for px, py in pts], fill=255)
    mask = mask_hi.resize((w, h), Image.Resampling.LANCZOS)
    crop.putalpha(mask)
    return crop


def extract_knight_pair(sheet: Image.Image, box: tuple[int, int, int, int]):
    """Split a knight pair box into active (left) and inactive (right) tokens."""
    x0, y0, x1, y1 = box
    mid = (x0 + x1) // 2
    # Active knight is on the left (completely unobstructed in front!)
    active_crop = sheet.crop((x0 - 6, y0 - 6, mid + 4, y1 + 6))
    active_img = remove_bg_floodfill(active_crop)

    # For inactive knight: crop starting past the active disk's right edge (~4px overlap)
    inactive_crop = sheet.crop((mid + 4, y0 - 6, x1 + 6, y1 + 6))
    inactive_img = remove_bg_floodfill(inactive_crop)
    return active_img, inactive_img


def main():
    ensure_dirs()
    sheet = Image.open(REF_DIR / "Catan_Models_Asset_Sheet_Reference.jpg").convert("RGB")

    # 1. Hex tiles (6)
    tiles = {
        "forest":    (88,  48,  253, 238),
        "pasture":   (288, 49,  453, 238),
        "fields":    (490, 48,  655, 238),
        "hills":     (690, 49,  855, 238),
        "mountains": (890, 49, 1055, 238),
        "desert":    (1090, 48, 1255, 238),
    }
    for name, box in tiles.items():
        img = extract_hex_tile(sheet, box)
        img.save(OUT_DIR / "tiles" / f"{name}.webp", "WEBP", quality=92, method=6)

    # 2. Buildings (4 types x 4 colors)
    buildings = {
        "settlement_red":     (90,  280, 210, 398),
        "settlement_blue":    (228, 280, 348, 398),
        "settlement_orange":  (88,  404, 210, 524),
        "settlement_white":   (230, 404, 348, 524),

        "city_red":           (382, 272, 516, 400),
        "city_blue":          (522, 272, 656, 400),
        "city_orange":        (382, 402, 516, 532),
        "city_white":         (522, 402, 656, 532),

        "city_wall_red":      (688, 268, 820, 398),
        "city_wall_blue":     (824, 268, 956, 398),
        "city_wall_orange":   (688, 402, 820, 534),
        "city_wall_white":    (824, 402, 956, 534),

        "metropolis_red":     (990, 258, 1124, 402),
        "metropolis_blue":    (1130, 258, 1264, 402),
        "metropolis_orange":  (990, 398, 1124, 544),
        "metropolis_white":   (1130, 398, 1264, 544),
    }
    for name, box in buildings.items():
        img = remove_bg_floodfill(sheet.crop(box))
        img.save(OUT_DIR / "pieces" / f"{name}.webp", "WEBP", quality=92, method=6)

    # 3. Knights (3 levels x 4 colors x active/inactive)
    knight_pairs = {
        ("1", "red"):    (86,  554, 210, 628),
        ("1", "blue"):   (226, 554, 350, 628),
        ("1", "orange"): (84,  640, 210, 714),
        ("1", "white"):  (226, 640, 350, 714),

        ("2", "red"):    (388, 552, 512, 628),
        ("2", "blue"):   (528, 552, 652, 628),
        ("2", "orange"): (386, 638, 512, 714),
        ("2", "white"):  (528, 638, 652, 714),

        ("3", "red"):    (690, 550, 814, 628),
        ("3", "blue"):   (830, 550, 956, 628),
        ("3", "orange"): (690, 636, 814, 714),
        ("3", "white"):  (830, 636, 956, 714),
    }
    for (lvl, color), box in knight_pairs.items():
        act, inact = extract_knight_pair(sheet, box)
        act.save(OUT_DIR / "pieces" / f"knight_{lvl}_{color}_active.webp", "WEBP", quality=92, method=6)
        inact.save(OUT_DIR / "pieces" / f"knight_{lvl}_{color}_inactive.webp", "WEBP", quality=92, method=6)

    # 4. Special pieces (robber, merchant, barbarian_ship)
    specials = {
        "robber":         (986, 582, 1054, 704),
        "merchant":       (1062, 584, 1128, 704),
        "barbarian_ship": (1138, 582, 1268, 706),
    }
    for name, box in specials.items():
        img = remove_bg_floodfill(sheet.crop(box))
        img.save(OUT_DIR / "pieces" / f"{name}.webp", "WEBP", quality=92, method=6)

    # 5. Hero background
    hero = Image.open(REF_DIR / "Catan_Menu_Hero_Background.jpg").convert("RGB")
    hero.save(OUT_DIR / "hero-bg.webp", "WEBP", quality=88, method=6)

    # 6. PWA icons (derived from forest tile + metropolis crest)
    icon_base = Image.new("RGBA", (512, 512), (24, 64, 92, 255))
    draw = ImageDraw.Draw(icon_base)
    # Warm golden hexagon badge
    cx, cy, r = 256, 256, 224
    hex_pts = [
        (cx + r * math.cos(math.radians(a)), cy + r * math.sin(math.radians(a)))
        for a in range(-90, 270, 60)
    ]
    draw.polygon(hex_pts, fill=(235, 198, 120, 255), outline=(120, 74, 28, 255))
    # Paste red metropolis centered
    metro = Image.open(OUT_DIR / "pieces" / "metropolis_red.webp").convert("RGBA")
    metro_resized = metro.resize((270, int(270 * metro.height / metro.width)), Image.Resampling.LANCZOS)
    icon_base.alpha_composite(
        metro_resized,
        ((512 - metro_resized.width) // 2, (512 - metro_resized.height) // 2 - 6),
    )
    icon_base.save(ROOT / "public" / "icons" / "icon-512.png", "PNG")
    icon_base.resize((192, 192), Image.Resampling.LANCZOS).save(ROOT / "public" / "icons" / "icon-192.png", "PNG")
    icon_base.resize((180, 180), Image.Resampling.LANCZOS).save(ROOT / "public" / "icons" / "apple-touch-icon.png", "PNG")

    print("Extracted all assets successfully!")


if __name__ == "__main__":
    main()
