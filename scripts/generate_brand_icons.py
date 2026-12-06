"""Generate ILONGOSTAN LODGE official logo, Google Search favicons, and visual QA sheet."""

from __future__ import annotations

import base64
import io
import math
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
PUBLIC_DIR = ROOT / "public"
DEFAULT_SOURCE = Path(
    r"C:\Users\MKT\.gemini\antigravity\brain\4bedb136-014b-4af5-bc48-97409e065b5c\.user_uploaded\media_1796321976266_6794e1c8.jpg"
)
PREVIEW_PATH = Path(
    r"C:\Users\MKT\.gemini\antigravity\brain\3daf9c5a-d925-41a5-b1c9-d7c7e00d3eb0\scratch\favicon-preview-sheet.png"
)

BG_RGB = (24, 24, 24)  # #181818
MASTER_SIZE = 1024
EMBLEM_TARGET_WIDTH = 680  # ~66.4% of 1024px -> leaves ~22.8% circular-safe margin for Google Search SERP
TAB_EMBLEM_TARGET_WIDTH = 810  # ~79.1% of 1024px -> bold, legible emblem in 16x16 and 32x32 square browser tabs


def luminance_to_rgba(rgb_arr: np.ndarray, low: float = 48.0, high: float = 210.0) -> Image.Image:
    """Convert dark-background monochrome artwork to crisp pure-white RGBA with smooth AA."""
    arr_f = rgb_arr.astype(np.float32)
    lum = 0.299 * arr_f[..., 0] + 0.587 * arr_f[..., 1] + 0.114 * arr_f[..., 2]
    alpha = np.clip((lum - low) / (high - low), 0.0, 1.0)
    rgba = np.zeros((*rgb_arr.shape[:2], 4), dtype=np.uint8)
    rgba[..., 0] = 255
    rgba[..., 1] = 255
    rgba[..., 2] = 255
    rgba[..., 3] = np.round(alpha * 255.0).astype(np.uint8)
    return Image.fromarray(rgba, mode="RGBA")


def trim_alpha(img: Image.Image) -> Image.Image:
    """Crop an RGBA image tightly to its non-zero alpha bounding box."""
    bbox = img.getbbox()
    if not bbox:
        raise RuntimeError("Trimmed image is completely transparent.")
    return img.crop(bbox)


def build_square_master(emblem_rgba: Image.Image, size: int = MASTER_SIZE, target_width: int = EMBLEM_TARGET_WIDTH) -> tuple[Image.Image, Image.Image]:
    """Center the cleaned emblem on a solid #181818 square canvas and return (rgb_master, scaled_emblem)."""
    ew, eh = emblem_rgba.size
    target_height = round(eh * (target_width / ew))
    corner_radius = math.hypot(target_width / 2.0, target_height / 2.0)
    max_safe = (size / 2.0) * 0.84
    if corner_radius > max_safe:
        scale = max_safe / corner_radius
        target_width = int(round(target_width * scale))
        target_height = int(round(target_height * scale))
        corner_radius = math.hypot(target_width / 2.0, target_height / 2.0)

    scaled_emblem = emblem_rgba.resize((target_width, target_height), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (size, size), (*BG_RGB, 255))
    ox = (size - target_width) // 2
    oy = (size - target_height) // 2
    canvas.alpha_composite(scaled_emblem, (ox, oy))
    margin_pct = (1.0 - (corner_radius / (size / 2.0))) * 100.0
    print(
        f"Square master emblem: {target_width}x{target_height} at ({ox},{oy}); "
        f"corner radius={corner_radius:.1f}px ({margin_pct:.1f}% circular-safe margin)"
    )
    return canvas.convert("RGB"), scaled_emblem


def resize_icon(master: Image.Image, size: int, sharpen_small: bool = True) -> Image.Image:
    """Downsample square master cleanly with LANCZOS and subtle sharpening at <=48px."""
    resized = master.resize((size, size), Image.Resampling.LANCZOS)
    if sharpen_small and size <= 48:
        resized = resized.filter(ImageFilter.UnsharpMask(radius=0.8, percent=90, threshold=2))
    return resized


def write_favicon_svg(emblem_rgba: Image.Image, out_path: Path) -> None:
    """Generate compact self-contained 512x512 SVG embedding lossless white/alpha PNG emblem."""
    ew, eh = emblem_rgba.size
    w512 = round(TAB_EMBLEM_TARGET_WIDTH * (512.0 / MASTER_SIZE))
    h512 = round(eh * (w512 / ew))
    x512 = (512 - w512) // 2
    y512 = (512 - h512) // 2

    # Save as compact grayscale+alpha PNG (white channels + smooth alpha) at native trimmed resolution
    la_emblem = emblem_rgba.convert("LA")
    buf = io.BytesIO()
    la_emblem.save(buf, format="PNG", optimize=True)
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")

    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" '
        'xmlns:xlink="http://www.w3.org/1999/xlink" '
        'viewBox="0 0 512 512" role="img" aria-label="ILONGOSTAN LODGE Logo">\n'
        '  <rect width="512" height="512" fill="#181818"/>\n'
        f'  <image x="{x512}" y="{y512}" width="{w512}" height="{h512}" '
        f'href="data:image/png;base64,{b64}" '
        f'xlink:href="data:image/png;base64,{b64}"/>\n'
        '</svg>\n'
    )
    out_path.write_text(svg, encoding="utf-8")


def build_circle_mask(size: int) -> Image.Image:
    """Create anti-aliased circular alpha mask using 4x supersampling."""
    big = Image.new("L", (size * 4, size * 4), 0)
    draw = ImageDraw.Draw(big)
    draw.ellipse((0, 0, size * 4 - 1, size * 4 - 1), fill=255)
    return big.resize((size, size), Image.Resampling.LANCZOS)


def generate_preview_sheet(
    serp_master: Image.Image,
    tab_master: Image.Image,
    icon48: Image.Image,
    icon96: Image.Image,
    icon180: Image.Image,
    icon512: Image.Image,
    full_logo: Image.Image,
    out_path: Path,
) -> None:
    """Render visual QA sheet simulating Google Search SERP, browser tabs, sizes, and circle mask."""
    sheet = Image.new("RGB", (1340, 760), (18, 19, 26))
    draw = ImageDraw.Draw(sheet)

    try:
        font_lg = ImageFont.truetype("arial.ttf", 22)
        font_md = ImageFont.truetype("arial.ttf", 16)
        font_sm = ImageFont.truetype("arial.ttf", 13)
    except OSError:
        font_lg = ImageFont.load_default()
        font_md = ImageFont.load_default()
        font_sm = ImageFont.load_default()

    draw.text((32, 24), "ILONGOSTAN LODGE — Brand Logo & Favicon Visual QA", fill=(212, 175, 55), font=font_lg)

    # 1. Mock Google Search SERP card (dark mode mobile style matching screenshot 2)
    draw.rounded_rectangle((32, 70, 580, 290), radius=16, fill=(32, 33, 36), outline=(60, 64, 67))
    draw.text((52, 86), "Google Search SERP Preview (26px Circular Icon)", fill=(154, 160, 166), font=font_sm)

    c26 = icon96.resize((26, 26), Image.Resampling.LANCZOS).convert("RGBA")
    c26.putalpha(build_circle_mask(26))
    sheet.paste(c26, (54, 126), c26)
    draw.text((92, 122), "ILONGOSTAN LODGE", fill=(232, 234, 237), font=font_md)
    draw.text((92, 142), "https://ilongostan.com", fill=(189, 193, 198), font=font_sm)
    draw.text((54, 178), "ILONGOSTAN LODGE", fill=(138, 180, 248), font=font_lg)
    draw.text(
        (54, 212),
        "Three prestigious destinations: Dodoma, Mbeya, and Dar es Salaam.",
        fill=(189, 193, 198),
        font=font_sm,
    )

    # Zoomed circular crop inspector (120px)
    draw.text((620, 70), "Circular Crop Check (120px)", fill=(154, 160, 166), font=font_sm)
    c120 = serp_master.resize((120, 120), Image.Resampling.LANCZOS).convert("RGBA")
    c120.putalpha(build_circle_mask(120))
    draw.ellipse((618, 98, 742, 222), outline=(212, 175, 55), width=2)
    sheet.paste(c120, (620, 100), c120)

    # Browser tab strip previews (light and dark tabs at 16px using tab_master)
    draw.text((810, 70), "Browser Tab Strips (16px tab_master)", fill=(154, 160, 166), font=font_sm)
    draw.rounded_rectangle((810, 100, 1290, 144), radius=10, fill=(45, 46, 52), outline=(80, 82, 90))
    i16 = resize_icon(tab_master, 16, sharpen_small=True)
    sheet.paste(i16, (826, 114))
    draw.text((852, 113), "ILONGOSTAN LODGE", fill=(240, 240, 240), font=font_sm)
    draw.rounded_rectangle((810, 164, 1290, 208), radius=10, fill=(242, 244, 247), outline=(210, 214, 220))
    sheet.paste(i16, (826, 178))
    draw.text((852, 177), "ILONGOSTAN LODGE", fill=(32, 33, 36), font=font_sm)

    # 2. Rendered icon sizes side-by-side
    draw.text((32, 320), "Generated Favicon Sizes (Exact Pixels)", fill=(212, 175, 55), font=font_md)
    x = 32
    for label, im in [("48x48", icon48), ("96x96", icon96), ("180x180 Apple", icon180), ("240px (from 512)", icon512.resize((240, 240), Image.Resampling.LANCZOS))]:
        w, h = im.size
        draw.rectangle((x - 1, 355, x + w, 356 + h), outline=(90, 94, 110))
        sheet.paste(im, (x, 356))
        draw.text((x, 364 + h), label, fill=(200, 204, 214), font=font_sm)
        x += max(w + 36, 110)

    # 3. Full Schema.org logo preview
    draw.text((810, 320), "Full Official Logo (public/logo.png 1024x682)", fill=(212, 175, 55), font=font_md)
    logo_thumb = full_logo.resize((480, 320), Image.Resampling.LANCZOS)
    draw.rectangle((809, 355, 809 + 482, 355 + 322), outline=(90, 94, 110))
    sheet.paste(logo_thumb, (810, 356))

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path, format="PNG", optimize=True)


def main() -> None:
    if not DEFAULT_SOURCE.exists():
        raise FileNotFoundError(f"Source logo image not found: {DEFAULT_SOURCE}")

    src_img = Image.open(DEFAULT_SOURCE).convert("RGB")
    src_arr = np.array(src_img)

    # 1. Clean full logo (1024x682) onto uniform #181818
    full_rgba = luminance_to_rgba(src_arr)
    full_canvas = Image.new("RGBA", src_img.size, (*BG_RGB, 255))
    full_canvas.alpha_composite(full_rgba, (0, 0))
    full_logo = full_canvas.convert("RGB")
    full_logo.save(PUBLIC_DIR / "logo.png", format="PNG", optimize=True)

    # 2. Extract and trim Band 1 (white sleeping-bed emblem) cleanly
    band1_crop = full_rgba.crop((380, 160, 665, 336))
    emblem_trimmed = trim_alpha(band1_crop)
    print(f"Trimmed emblem bbox size: {emblem_trimmed.size}")

    # 3. Build two square masters:
    #    - serp_master: circular-safe padding (680px emblem) for 48/96/144/192/512/180px icons (Google SERP + touch)
    #    - tab_master: bold 810px emblem (~10% padding) for crisp 16x16 and 32x32 browser tab icons
    serp_master, _ = build_square_master(emblem_trimmed, target_width=EMBLEM_TARGET_WIDTH)
    tab_master, _ = build_square_master(emblem_trimmed, target_width=TAB_EMBLEM_TARGET_WIDTH)

    icon512 = resize_icon(serp_master, 512, sharpen_small=False)
    icon192 = resize_icon(serp_master, 192, sharpen_small=False)
    icon180 = resize_icon(serp_master, 180, sharpen_small=False)
    icon144 = resize_icon(serp_master, 144, sharpen_small=False)
    icon96 = resize_icon(serp_master, 96, sharpen_small=False)
    icon48 = resize_icon(serp_master, 48, sharpen_small=False)
    icon32 = resize_icon(tab_master, 32, sharpen_small=False)
    icon16 = resize_icon(tab_master, 16, sharpen_small=False)

    png_targets = [
        ("favicon-512x512.png", icon512),
        ("favicon-192x192.png", icon192),
        ("apple-touch-icon.png", icon180),
        ("favicon-144x144.png", icon144),
        ("favicon-96x96.png", icon96),
        ("favicon-48x48.png", icon48),
        ("favicon-32x32.png", icon32),
        ("favicon-16x16.png", icon16),
        ("brand-bed-512x512.png", icon512),
        ("brand-bed-192x192.png", icon192),
        ("brand-bed-touch.png", icon180),
        ("brand-bed-144x144.png", icon144),
        ("brand-bed-96x96.png", icon96),
        ("brand-bed-48x48.png", icon48),
        ("brand-bed-32x32.png", icon32),
        ("brand-bed-16x16.png", icon16),
    ]
    for fname, im_obj in png_targets:
        im_obj.save(PUBLIC_DIR / fname, format="PNG", optimize=True)

    # Multi-size ICO: 48px circular-safe + crisp 32px/16px tab icons
    for ico_name in ("favicon.ico", "brand-bed-icon.ico"):
        icon48.save(
            PUBLIC_DIR / ico_name,
            format="ICO",
            sizes=[(48, 48), (32, 32), (16, 16)],
            append_images=[icon32, icon16],
        )

    # 4. Self-contained crisp SVG (tab_master proportions + dual href/xlink:href)
    write_favicon_svg(emblem_trimmed, PUBLIC_DIR / "favicon.svg")
    write_favicon_svg(emblem_trimmed, PUBLIC_DIR / "brand-bed-icon.svg")

    # 5. Visual QA preview contact sheet
    generate_preview_sheet(
        serp_master=serp_master,
        tab_master=tab_master,
        icon48=icon48,
        icon96=icon96,
        icon180=icon180,
        icon512=icon512,
        full_logo=full_logo,
        out_path=PREVIEW_PATH,
    )

    for fname in [
        "logo.png",
        "favicon.ico",
        "favicon.svg",
        "favicon-16x16.png",
        "favicon-32x32.png",
        "favicon-48x48.png",
        "favicon-96x96.png",
        "favicon-144x144.png",
        "favicon-192x192.png",
        "favicon-512x512.png",
        "apple-touch-icon.png",
        "brand-bed-icon.ico",
        "brand-bed-icon.svg",
        "brand-bed-16x16.png",
        "brand-bed-32x32.png",
        "brand-bed-48x48.png",
        "brand-bed-96x96.png",
        "brand-bed-144x144.png",
        "brand-bed-192x192.png",
        "brand-bed-512x512.png",
        "brand-bed-touch.png",
    ]:
        p = PUBLIC_DIR / fname
        print(f"Wrote {p.relative_to(ROOT)} ({p.stat().st_size} bytes)")
    print(f"Wrote preview sheet: {PREVIEW_PATH}")


if __name__ == "__main__":
    main()
