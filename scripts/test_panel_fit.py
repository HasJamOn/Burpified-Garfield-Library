#!/usr/bin/env python3
"""Unit tests for the image pipeline (panel_fit.py) - SYNTHETIC fixtures only.

Licensing rule: never add real strip art or derived crops as test fixtures;
every image below is generated in-memory or in a temp dir. Plain python (no
pytest), same contract as the node suites: prints "N passed, M failed" and
exits non-zero on failure.

Run:  python scripts/test_panel_fit.py
"""
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from PIL import Image, ImageDraw  # noqa: E402

import panel_fit as P  # noqa: E402

PASSED = 0
FAILED = 0


def check(name, cond, detail=""):
    global PASSED, FAILED
    if cond:
        PASSED += 1
    else:
        FAILED += 1
        print(f"FAIL: {name} {detail}")


def daily_three_panel(with_bottom_band=False):
    """Synthetic 900x300 daily: 3 gray panels, 3px white gutters/edges.

    Panels occupy rows 3..296 (or 3..294 with a full-width black bottom band
    at rows 295..299); gutters at columns 297-299 and 597-599.
    """
    im = Image.new("RGB", (900, 300), (255, 255, 255))
    d = ImageDraw.Draw(im)
    bottom = 294 if with_bottom_band else 296
    for x0, x1 in ((0, 296), (300, 596), (600, 899)):
        d.rectangle((x0, 3, x1, bottom), fill=(128, 128, 128))
    if with_bottom_band:
        d.rectangle((0, 295, 899, 299), fill=(0, 0, 0))
    return im


def bordered_daily():
    """Synthetic 900x300 daily: 3 panels with crisp 3px black borders,
    full height, white interiors and gutters."""
    im = Image.new("RGB", (900, 300), (255, 255, 255))
    d = ImageDraw.Draw(im)
    for x0, x1 in ((0, 297), (301, 598), (602, 899)):
        d.rectangle((x0, 0, x1, 299), outline=(0, 0, 0), width=3)
    return im


def master_file(tmpdir, name, size, block_at, block_size, color):
    """White master with a solid content block; returns its path."""
    im = Image.new("RGB", size, (255, 255, 255))
    ImageDraw.Draw(im).rectangle(
        (block_at[0], block_at[1], block_at[0] + block_size[0] - 1,
         block_at[1] + block_size[1] - 1), fill=color)
    pth = Path(tmpdir) / name
    im.save(pth)
    return pth


def test_png_dimensions(tmp):
    pth = Path(tmp) / "dims.png"
    Image.new("RGB", (37, 11), (1, 2, 3)).save(pth)
    check("png_dimensions real", P.png_dimensions(pth) == (37, 11))
    txt = Path(tmp) / "notpng.png"
    txt.write_bytes(b"definitely not a png file, padded to be long enough!!")
    check("png_dimensions non-png -> None", P.png_dimensions(txt) is None)
    trunc = Path(tmp) / "trunc.png"
    trunc.write_bytes(pth.read_bytes()[:10])
    check("png_dimensions truncated -> None", P.png_dimensions(trunc) is None)
    check("png_dimensions missing -> None", P.png_dimensions(Path(tmp) / "nope.png") is None)


def test_find_white_gutters():
    im = Image.new("L", (100, 50), 255)
    ImageDraw.Draw(im).rectangle((10, 0, 19, 49), fill=0)
    check("gutters x spans", P.find_white_gutters(im, "x") == [(0, 9), (20, 99)])
    im2 = Image.new("L", (50, 100), 255)
    ImageDraw.Draw(im2).rectangle((0, 40, 49, 99), fill=0)
    check("gutters y spans", P.find_white_gutters(im2, "y") == [(0, 39)])
    check("gutters none", P.find_white_gutters(Image.new("L", (50, 50), 100), "x") == [])


def test_content_bbox():
    im = Image.new("RGB", (200, 100), (255, 255, 255))
    ImageDraw.Draw(im).rectangle((70, 30, 129, 69), fill=(0, 0, 0))
    check("content_bbox padded 2px", P._content_bbox(im) == (68, 28, 132, 72),
          str(P._content_bbox(im)))
    blank = Image.new("RGB", (60, 40), (255, 255, 255))
    check("content_bbox all-white -> full", P._content_bbox(blank) == (0, 0, 60, 40))


def test_snap_top_to_divider():
    im = Image.new("L", (100, 60), 255)
    ImageDraw.Draw(im).rectangle((0, 30, 99, 30), fill=0)
    check("snap: below divider -> cand+1", P._snap_top_to_divider(im, 0, 40, 100) == 31)
    # text-awareness guard: credit-line rows between divider and box top
    im2 = im.copy()
    d = ImageDraw.Draw(im2)
    for y in (33, 34, 35, 36):
        for x in range(0, 100, 5):
            d.point((x, y), fill=0)
    check("snap: text guard keeps top", P._snap_top_to_divider(im2, 0, 40, 100) == 40)
    plain = Image.new("L", (100, 60), 255)
    check("snap: no dark row keeps top", P._snap_top_to_divider(plain, 0, 40, 100) == 40)
    check("snap: top<=0 passthrough", P._snap_top_to_divider(im, 0, 0, 100) == 0)


def test_detect_bbox_daily():
    box = P.detect_last_panel_bbox(daily_three_panel())
    check("detect_last_panel_bbox daily -> last third", box == (600, 3, 900, 297), str(box))


def test_detect_box_borders():
    box = P.detect_last_panel_box_borders(bordered_daily())
    check("box_borders bordered daily", box == (602, 0, 900, 300), str(box))
    check("box_borders borderless -> None",
          P.detect_last_panel_box_borders(daily_three_panel()) is None)


def test_extract_date():
    check("extract_date dashed", P.extract_date(Path("x/1978-06-19.png")) == (1978, 6, 19))
    check("extract_date underscore", P.extract_date(Path("strip_2001_07_13.jpg")) == (2001, 7, 13))
    check("extract_date none", P.extract_date(Path("nodate.png")) is None)
    check("extract_date year lo", P.extract_date(Path("1899-01-01.png")) is None)
    check("extract_date year hi", P.extract_date(Path("2100-01-01.png")) is None)


def test_fit_master_to_box():
    check("fit: empty masters -> None", P.fit_master_to_box([], 100, 100) is None)

    # square master: 100x100 white, gray 80x80 content block at (10,10)
    # (RGBA like load_masters produces - paste uses the alpha channel as mask)
    sq = Image.new("RGBA", (100, 100), (255, 255, 255, 255))
    ImageDraw.Draw(sq).rectangle((10, 10, 89, 89), fill=(60, 60, 60, 255))
    sq_bb = P._content_bbox(sq)
    check("fit: square content bbox", sq_bb == (8, 8, 92, 92), str(sq_bb))
    masters = [(1.0, sq, sq_bb)]

    # contain properties across target aspects (panel-fit rule: never
    # stretch, never crop; content fills one full dimension)
    for tw, th in [(160, 80), (100, 100), (120, 90), (200, 60), (90, 120), (400, 400)]:
        rep = {}
        out = P.fit_master_to_box(masters, tw, th, report=rep)
        check(f"fit {tw}x{th}: canvas == box", out is not None and out.size == (tw, th))
        filled = rep.get("fill", 0) * max(tw, th)
        check(f"fit {tw}x{th}: fill ~1.0",
              0.99 * max(tw, th) <= filled <= 1.01 * max(tw, th) + 1, str(rep))

    # nearest-CONTENT-aspect selection, pixel-sampled
    wide = Image.new("RGBA", (200, 80), (255, 255, 255, 255))
    ImageDraw.Draw(wide).rectangle((10, 15, 189, 64), fill=(0, 0, 0, 255))
    wide_bb = P._content_bbox(wide)
    two = [(1.0, sq, sq_bb), (184 / 54, wide, wide_bb)]
    out_a = P.fit_master_to_box(two, 160, 80)   # aspect 2.0 -> square wins
    check("fit: nearest aspect picks square", out_a.getpixel((80, 40))[:3] == (60, 60, 60),
          str(out_a.getpixel((80, 40))))
    out_b = P.fit_master_to_box(two, 340, 100)  # aspect 3.4 -> wide wins
    check("fit: nearest aspect picks wide", out_b.getpixel((170, 50))[:3] == (0, 0, 0),
          str(out_b.getpixel((170, 50))))

    # upscale reporting (small master into a big box)
    rep = {}
    P.fit_master_to_box([(1.0, sq, (10, 10, 90, 90))], 400, 400, report=rep)
    check("fit: upscale reported", rep.get("upscale", 0) > 1.0, str(rep))


def test_load_masters(tmp):
    mdir = Path(tmp) / "masters"
    mdir.mkdir(exist_ok=True)
    master_file(str(mdir), "master_test.png", (200, 200), (50, 50), (100, 100), (0, 0, 255))
    masters = P.load_masters(mdir)
    check("load_masters finds file", len(masters) == 1)
    if masters:
        aspect, _im, bb = masters[0]
        check("load_masters content bbox", bb == (48, 48, 152, 152), str(bb))
        check("load_masters content aspect ~1", abs(aspect - 1.0) < 0.01, str(aspect))
    check("load_masters None dir", P.load_masters(None) == [])


def test_replace_last_panel(tmp):
    # date keys must not collide with the real manual/override tables
    date_key = next(d for d in ("1980-01-02", "1980-01-03", "1980-01-04", "1980-01-05")
                    if d not in P.MANUAL_LAST_PANEL_BOXES)
    red = Image.new("RGBA", (100, 100), (255, 0, 0, 255))
    tmpdir = Path(tmp)

    # (a) stretch path (no masters): panel lands in the detected box,
    #     neighbors and margins untouched
    src = tmpdir / f"{date_key}.png"
    daily_three_panel().save(src)
    out = tmpdir / "out_a.png"
    P.replace_last_panel(src, red, out)
    o = Image.open(out).convert("RGB")
    check("replace a: size preserved", o.size == (900, 300))
    check("replace a: panel replaced", o.getpixel((750, 150)) == (255, 0, 0),
          str(o.getpixel((750, 150))))
    check("replace a: panel 1 untouched", o.getpixel((150, 150)) == (128, 128, 128))
    check("replace a: top margin untouched", o.getpixel((750, 1)) == (255, 255, 255))
    check("replace a: bottom margin untouched", o.getpixel((750, 298)) == (255, 255, 255))

    # (b) masters path: fitted master content replaces the panel (not red)
    mdir = tmpdir / "masters"
    mdir.mkdir(exist_ok=True)
    master_file(str(mdir), "master_x.png", (200, 200), (50, 50), (100, 100), (0, 0, 255))
    masters = P.load_masters(mdir)
    out2 = tmpdir / "out_b.png"
    P.replace_last_panel(src, red, out2, masters)
    o2 = Image.open(out2).convert("RGB")
    px = o2.getpixel((750, 150))
    check("replace b: master content (blue) not red", px[2] > 200 and px[0] < 100, str(px))
    check("replace b: panel 1 untouched", o2.getpixel((150, 150)) == (128, 128, 128))

    # (c) bottom dark-border guard: full-width black band survives,
    #     replacement snaps above it
    src3 = tmpdir / "1980-02-02.png"
    daily_three_panel(with_bottom_band=True).save(src3)
    out3 = tmpdir / "out_c.png"
    P.replace_last_panel(src3, red, out3)
    o3 = Image.open(out3).convert("RGB")
    check("replace c: panel replaced", o3.getpixel((750, 150)) == (255, 0, 0))
    check("replace c: last pasted row", o3.getpixel((750, 294)) == (255, 0, 0),
          str(o3.getpixel((750, 294))))
    check("replace c: border band preserved", o3.getpixel((750, 297)) == (0, 0, 0),
          str(o3.getpixel((750, 297))))


def main():
    with tempfile.TemporaryDirectory() as tmp:
        test_png_dimensions(tmp)
        test_find_white_gutters()
        test_content_bbox()
        test_snap_top_to_divider()
        test_detect_bbox_daily()
        test_detect_box_borders()
        test_extract_date()
        test_fit_master_to_box()
        test_load_masters(tmp)
        test_replace_last_panel(tmp)
    print(f"panel-fit tests: {PASSED} passed, {FAILED} failed")
    return 1 if FAILED else 0


if __name__ == "__main__":
    sys.exit(main())
