import json
import os
from pathlib import Path
from PIL import Image, ImageOps

ROOT = Path(__file__).resolve().parent.parent
PUBLIC_MEDIA = ROOT / "public" / "media"

SOURCE_GROUPS = [
    ("tour", ROOT / "TOUR" / "photo"),
    ("rooms/standard", ROOT / "rooms explore" / "STANDARD" / "ROOM PICS FOR STANDARD ROOMS"),
    ("rooms/executive", ROOT / "rooms explore" / "DELUXE" / "EXECUTIVE" / "ROOM PICS FOR EXECUTIVE ROOM"),
    ("rooms/king", ROOT / "rooms explore" / "DELUXE" / "ROYAL" / "KING" / "ROOM PICS FOR THE KING ROOM"),
    ("rooms/prince", ROOT / "rooms explore" / "DELUXE" / "ROYAL" / "PRINCE" / "PICTURES FOR THE PRINCE ROOM"),
    ("rooms/queen", ROOT / "rooms explore" / "DELUXE" / "ROYAL" / "QUEEN" / "ROOM PICS FOR THE QUEEN ROOM"),
]

MAX_MAIN_EDGE = 2560
THUMB_WIDTH = 960


def optimize_group(rel_group: str, src_dir: Path, manifest: dict):
    out_dir = PUBLIC_MEDIA / rel_group
    out_dir.mkdir(parents=True, exist_ok=True)
    if not src_dir.exists():
        raise FileNotFoundError(f"Missing media directory: {src_dir}")

    files = sorted([p for p in src_dir.iterdir() if p.is_file() and p.suffix.lower() in {".jpg", ".jpeg", ".png"}])
    group_entries = []
    for src in files:
        stem = src.stem
        orig_bytes = src.stat().st_size
        with Image.open(src) as im:
            im = ImageOps.exif_transpose(im)
            if im.mode != "RGB":
                im = im.convert("RGB")

            w, h = im.size
            longest = max(w, h)
            if longest > MAX_MAIN_EDGE:
                scale = MAX_MAIN_EDGE / float(longest)
                new_w = max(1, int(round(w * scale)))
                new_h = max(1, int(round(h * scale)))
                main_im = im.resize((new_w, new_h), Image.Resampling.LANCZOS)
            else:
                main_im = im.copy()

            mw, mh = main_im.size
            if mw > THUMB_WIDTH:
                thumb_h = max(1, int(round(mh * (THUMB_WIDTH / float(mw)))))
                thumb_im = main_im.resize((THUMB_WIDTH, thumb_h), Image.Resampling.LANCZOS)
            else:
                thumb_im = main_im.copy()

            webp_path = out_dir / f"{stem}.webp"
            avif_path = out_dir / f"{stem}.avif"
            thumb_path = out_dir / f"{stem}-thumb.webp"

            main_im.save(webp_path, format="WEBP", quality=92, method=6)
            main_im.save(avif_path, format="AVIF", quality=82, speed=5)
            thumb_im.save(thumb_path, format="WEBP", quality=88, method=6)

            webp_bytes = webp_path.stat().st_size
            avif_bytes = avif_path.stat().st_size
            thumb_bytes = thumb_path.stat().st_size

            manifest["totals"]["sourceBytes"] += orig_bytes
            manifest["totals"]["webpBytes"] += webp_bytes
            manifest["totals"]["avifBytes"] += avif_bytes
            manifest["totals"]["thumbBytes"] += thumb_bytes
            manifest["totals"]["count"] += 1

            group_entries.append({
                "name": src.name,
                "width": mw,
                "height": mh,
                "sourceBytes": orig_bytes,
                "webp": f"/media/{rel_group}/{stem}.webp",
                "webpBytes": webp_bytes,
                "avif": f"/media/{rel_group}/{stem}.avif",
                "avifBytes": avif_bytes,
                "thumb": f"/media/{rel_group}/{stem}-thumb.webp",
                "thumbBytes": thumb_bytes,
            })
    manifest["groups"][rel_group] = group_entries


def main():
    manifest = {
        "generatedAt": "2026-12-01T00:00:00Z",
        "totals": {
            "count": 0,
            "sourceBytes": 0,
            "webpBytes": 0,
            "avifBytes": 0,
            "thumbBytes": 0,
        },
        "groups": {},
    }
    for rel_group, src_dir in SOURCE_GROUPS:
        optimize_group(rel_group, src_dir, manifest)

    t = manifest["totals"]
    if t["sourceBytes"] > 0:
        t["webpSavingsPct"] = round((1.0 - (t["webpBytes"] / float(t["sourceBytes"]))) * 100.0, 2)
        t["avifSavingsPct"] = round((1.0 - (t["avifBytes"] / float(t["sourceBytes"]))) * 100.0, 2)

    PUBLIC_MEDIA.mkdir(parents=True, exist_ok=True)
    (PUBLIC_MEDIA / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(json.dumps(t, indent=2))


if __name__ == "__main__":
    main()
