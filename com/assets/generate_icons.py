import os
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ASSETS_DIR = os.path.join(ROOT, 'assets')
ANDROID_RES = os.path.join(ROOT, 'COM MOBILE', 'res')


def draw_com_crest(size: int) -> Image.Image:
    scale = 4
    w = size * scale
    img = Image.new('RGBA', (w, w), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)

    # Rounded dark obsidian tile
    pad = int(w * 0.04)
    radius = int(w * 0.22)
    d.rounded_rectangle([pad, pad, w - pad, w - pad], radius=radius, fill=(10, 10, 18, 255))

    # Subtle inner radial glow bands
    cx, cy = w // 2, w // 2
    for step, alpha in [(0.42, 22), (0.34, 34), (0.26, 48)]:
        r = int(w * step)
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(212, 168, 83, alpha))

    # Outer chamfered gold border
    border_w = max(2, int(w * 0.022))
    d.rounded_rectangle(
        [pad + border_w, pad + border_w, w - pad - border_w, w - pad - border_w],
        radius=max(4, radius - border_w),
        outline=(212, 168, 83, 215),
        width=border_w,
    )

    # Inner circular gold architectural gauge ring
    ring_r = int(w * 0.31)
    ring_w = max(2, int(w * 0.018))
    d.ellipse([cx - ring_r, cy - ring_r, cx + ring_r, cy + ring_r], outline=(232, 199, 123, 235), width=ring_w)

    # Corner telemetry ticks
    tick_len = int(w * 0.06)
    for angle_dx, angle_dy in [(0, -1), (0, 1), (-1, 0), (1, 0)]:
        x1 = cx + angle_dx * (ring_r + int(w * 0.03))
        y1 = cy + angle_dy * (ring_r + int(w * 0.03))
        x2 = x1 + angle_dx * tick_len
        y2 = y1 + angle_dy * tick_len
        d.line([(x1, y1), (x2, y2)], fill=(232, 199, 123, 220), width=ring_w)

    # Centered "COM" wordmark in serif/sans if system font exists, else crisp vector bars
    font = None
    for candidate in [
        r'C:\Windows\Fonts\georgiab.ttf',
        r'C:\Windows\Fonts\timesbd.ttf',
        r'C:\Windows\Fonts\segoeui.ttf',
        r'C:\Windows\Fonts\arialbd.ttf',
    ]:
        if os.path.exists(candidate):
            try:
                font = ImageFont.truetype(candidate, int(w * 0.24))
                break
            except Exception:
                pass

    if font:
        txt = 'COM'
        bbox = d.textbbox((0, 0), txt, font=font)
        tw = bbox[2] - bbox[0]
        th = bbox[3] - bbox[1]
        tx = cx - tw // 2 - bbox[0]
        ty = cy - th // 2 - bbox[1]
        d.text((tx, ty + int(w * 0.01)), txt, fill=(0, 0, 0, 140), font=font)
        d.text((tx, ty), txt, fill=(244, 217, 148, 255), font=font)
    else:
        bar = int(w * 0.14)
        d.rectangle([cx - bar, cy - bar // 2, cx + bar, cy + bar // 2], fill=(232, 199, 123, 255))

    return img.resize((size, size), Image.Resampling.LANCZOS)


def main():
    os.makedirs(ASSETS_DIR, exist_ok=True)
    master = draw_com_crest(512)
    master_path = os.path.join(ASSETS_DIR, 'com-512.png')
    master.save(master_path, format='PNG')

    ico_path = os.path.join(ASSETS_DIR, 'com.ico')
    master.save(ico_path, format='ICO', sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])

    densities = {
        'mipmap-mdpi': 48,
        'mipmap-hdpi': 72,
        'mipmap-xhdpi': 96,
        'mipmap-xxhdpi': 144,
        'mipmap-xxxhdpi': 192,
    }
    for folder, px in densities.items():
        out_dir = os.path.join(ANDROID_RES, folder)
        os.makedirs(out_dir, exist_ok=True)
        icon = draw_com_crest(px)
        icon.save(os.path.join(out_dir, 'ic_launcher.png'), format='PNG')
        icon.save(os.path.join(out_dir, 'ic_launcher_round.png'), format='PNG')

    print(f'Generated icons cleanly in {ASSETS_DIR} and {ANDROID_RES}')


if __name__ == '__main__':
    main()
