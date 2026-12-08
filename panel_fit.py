"""Image pipeline: last-panel detection, master fitting, strip replacement.

Pure image geometry - no HTML. The CLI (recreate_garfield_archive.py) and the
page generators (pagegen.py) sit on top of this module. The rules encoded here
are prose-documented in GOAL.md ("Panel-fit rule", QA rounds 2-6): never
stretch, never crop; content-aware contain fit from nearest-aspect masters;
border-anchored detection for bordered B&W dailies with validity gates;
bottom dark-border guard; divider snap with the text-awareness guard.

Tests: scripts/test_panel_fit.py (synthetic fixtures only - never commit
real strip art; see the licensing note in README.md).
"""
from __future__ import annotations

import re
import struct
from pathlib import Path
from typing import Iterable

from PIL import Image, ImageOps

try:
    import numpy as _np

    _HAS_NUMPY = True
except ImportError:
    _HAS_NUMPY = False


DATE_RE = re.compile(r"(\d{4})[-_]?(\d{2})[-_]?(\d{2})")
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"}

try:
    _RESAMPLE = Image.Resampling.LANCZOS
except AttributeError:  # Pillow < 9.1
    _RESAMPLE = Image.LANCZOS



def png_dimensions(path: Path) -> tuple[int, int] | None:
    """Read (width, height) straight from a PNG's IHDR header (no PIL decode).

    Used to emit width/height attributes on month-page <img> tags so browsers
    reserve the exact aspect box for lazy-loaded strips (no CLS). Returns None
    for unreadable files; callers then simply omit the attributes.
    """
    try:
        with open(path, "rb") as f:
            head = f.read(24)
        if len(head) >= 24 and head[:8] == b"\x89PNG\r\n\x1a\n" and head[12:16] == b"IHDR":
            w, h = struct.unpack(">II", head[16:24])
            if w > 0 and h > 0:
                return w, h
    except OSError:
        pass
    return None


def find_white_gutters(gray_img: Image.Image, axis: str, threshold: int = 240, min_ratio: float = 0.92) -> list[tuple[int, int]]:
    """Find contiguous near-white bands along x (columns) or y (rows)."""
    w, h = gray_img.size
    if _HAS_NUMPY:
        a = _np.asarray(gray_img)
        ratio = (a >= threshold).mean(axis=0 if axis == "x" else 1)
        is_gutter = ratio >= min_ratio
        spans: list[tuple[int, int]] = []
        in_span = False
        start = 0
        for i, g in enumerate(is_gutter):
            if g and not in_span:
                in_span = True
                start = i
            elif not g and in_span:
                in_span = False
                spans.append((start, i - 1))
        if in_span:
            spans.append((start, len(is_gutter) - 1))
        return spans
    px = gray_img.load()
    spans: list[tuple[int, int]] = []
    in_span = False
    start = 0

    if axis == "x":
        for x in range(w):
            white_count = sum(1 for y in range(h) if px[x, y] >= threshold)
            is_gutter = (white_count / max(h, 1)) >= min_ratio
            if is_gutter and not in_span:
                in_span = True
                start = x
            elif not is_gutter and in_span:
                in_span = False
                spans.append((start, x - 1))
        if in_span:
            spans.append((start, w - 1))
    else:
        for y in range(h):
            white_count = sum(1 for x in range(w) if px[x, y] >= threshold)
            is_gutter = (white_count / max(w, 1)) >= min_ratio
            if is_gutter and not in_span:
                in_span = True
                start = y
            elif not is_gutter and in_span:
                in_span = False
                spans.append((start, y - 1))
        if in_span:
            spans.append((start, h - 1))

    return spans


def _snap_top_to_divider(gray: Image.Image, left: int, top: int, right: int,
                         max_up: int = 24) -> int:
    """
    Move a panel-box top up so it sits just below the nearest dark divider row.

    QA round 3 (2026-12-06): detect_last_panel_bbox placed box tops 3-18px
    BELOW the divider on 19 strips (e.g. 2014-08-31), leaving a sliver of the
    original final panel's top edge exposed above the replacement. Snapping the
    top to (last dark row + 1) within a bounded search window fixes all known
    cases; the dark row itself (the border) stays outside the box, so the
    previous panel's divider remains visible.
    """
    if right <= left or top <= 0:
        return top
    if not _HAS_NUMPY:
        return top
    y0 = max(0, top - max_up)
    band = _np.asarray(gray)[y0:top, left:right]
    if band.shape[0] == 0:
        return top
    gray_arr = _np.asarray(gray)
    dark_rows = _np.where((band < 100).mean(axis=1) > 0.5)[0]
    if len(dark_rows) == 0:
        return top
    cand = y0 + int(dark_rows[-1])
    if cand + 1 >= top:
        return top
    # Text-awareness guard (QA round 4): some strips carry a signature or
    # syndication credit line (e.g. "JIM DAVIES 3-6", "Distributed by Andrews
    # McMeel Syndication") in the whitespace between the divider and the true
    # panel top. Such a band holds >=3 partially-dark (text-like) rows AND at
    # least one row with a substantial dark fraction (>=0.12). Faint thin-line
    # slivers (max fraction <=0.08, e.g. 1996-02-18) still snap; dense text
    # blocks keep the old top so the replacement never covers a credit.
    band2 = gray_arr[cand + 1:top, left:right]
    if band2.shape[0]:
        frac = (band2 < 100).mean(axis=1)
        n_text = int(((frac > 0.04) & (frac <= 0.5)).sum())
        if n_text >= 3 and float(frac.max()) >= 0.12:
            return top
    return cand + 1


def detect_last_panel_bbox(strip: Image.Image) -> tuple[int, int, int, int]:
    """
    Detect the bounding box (left, top, right, bottom) of the last panel.
    Works for both single-row 3-panel daily strips and multi-row Sunday strips.
    """
    rgb = strip.convert("RGB")
    gray = ImageOps.grayscale(rgb)
    w, h = gray.size

    # 0. Tall stacked strips (mobile/reprint vertical formats, h > 1.15*w):
    # the last row is ONE full-width panel. The 3-column assumption used
    # below cuts off two thirds of it (QA 2026-12-05: 2015-06-07,
    # 2018-12-30, 2023-02-05, 1997-07-06).
    if h > int(w * 1.15):
        row_gutters = find_white_gutters(gray, axis="y")
        row_cuts = [(s, e) for (s, e) in row_gutters
                    if s > int(h * 0.08) and e < int(h * 0.92) and (e - s + 1) >= 2]
        row_top = row_cuts[-1][1] + 1 if row_cuts else 0
        last = gray.crop((0, row_top, w, h))
        lw, lh = last.size
        cg = find_white_gutters(last, axis="x")
        cl, cr = 0, lw
        if cg and cg[0][0] == 0:
            cl = cg[0][1] + 1
        if cg and cg[-1][1] == lw - 1:
            cr = cg[-1][0]
        rg = find_white_gutters(last, axis="y")
        p_top = row_top + (rg[0][1] + 1 if rg and rg[0][0] == 0 else 0)
        p_bottom = row_top + (rg[-1][0] if rg and rg[-1][1] == lh - 1 else lh)
        p_top = _snap_top_to_divider(gray, cl, p_top, cr)
        if p_bottom > p_top and cr > cl:
            return (cl, p_top, cr, p_bottom)

    # 1. Detect rows (for Sunday strips vs daily strips)
    row_gutters = find_white_gutters(gray, axis="y")
    interior_row_cuts = [
        (s, e) for (s, e) in row_gutters if s > int(h * 0.08) and e < int(h * 0.92) and (e - s + 1) >= 2
    ]

    row_top = interior_row_cuts[-1][1] + 1 if interior_row_cuts else 0
    row_bottom = h

    # Trim outer top/bottom white margin of the last row
    last_row_gray = gray.crop((0, row_top, w, row_bottom))
    rw, rh = last_row_gray.size
    col_gutters = find_white_gutters(last_row_gray, axis="x")

    # Trim outer left/right white margins
    content_left = 0
    content_right = rw
    if col_gutters and col_gutters[0][0] == 0:
        content_left = col_gutters[0][1] + 1
    if col_gutters and col_gutters[-1][1] == rw - 1:
        content_right = col_gutters[-1][0]

    # Find interior vertical gutters inside the last row
    interior_col_cuts = [
        (s, e)
        for (s, e) in col_gutters
        if s > content_left + int((content_right - content_left) * 0.15)
        and e < content_right - int((content_right - content_left) * 0.10)
        and (e - s + 1) >= 2
    ]

    content_w = max(1, content_right - content_left)

    def _relaxed_cuts():
        """Re-scan the last row for gutters with looser thresholds: faded
        borders can leave the final gutter only ~70-90% white or 1px wide,
        which the strict scan rejects (QA 2026-12-05: 71 strips had their
        last-panel box swallow two panels because of this)."""
        for th, ratio in ((225, 0.70), (200, 0.55)):
            gut = find_white_gutters(last_row_gray, axis="x", threshold=th,
                                     min_ratio=ratio)
            out = [(s, e) for (s, e) in gut
                   if s > content_left + int(content_w * 0.15)
                   and e < content_right - int(content_w * 0.10)]
            if out:
                return out
        return []

    if interior_col_cuts:
        panel_left = interior_col_cuts[-1][1] + 1
        # Sanity check: a daily's last panel is ~1/3 of the row. A box that
        # is too wide means the final gutter was missed (two panels covered);
        # too narrow means an interior content edge was taken for a gutter
        # (a sliver of the real panel). Re-anchor via relaxed gutter scan.
        pw = content_right - panel_left
        if pw > 0.45 * content_w or pw < 0.15 * content_w:
            cands = []
            for (s, e) in _relaxed_cuts():
                w_after = content_right - (e + 1)
                if 0.18 * content_w <= w_after <= 0.50 * content_w:
                    cands.append(e + 1)
            if cands:
                # Prefer the candidate nearest the expected panel start (~2/3
                # of the row): a false interior edge near the right end would
                # win a max() pick (QA 2026-12-05: 1992-12-22 latched onto a
                # doorframe 58px into the last panel).
                expected = content_left + (2 * content_w) // 3
                panel_left = min(cands, key=lambda c: (abs(c - expected), c))
    else:
        # Fallback: rightmost third of the row
        panel_left = content_left + int((content_right - content_left) * (2 / 3))

    # Refine top/bottom of the last panel within [panel_left, content_right]
    panel_slice = gray.crop((panel_left, row_top, content_right, row_bottom))
    pw, ph = panel_slice.size
    p_row_gutters = find_white_gutters(panel_slice, axis="y")
    p_top = row_top + (p_row_gutters[0][1] + 1 if p_row_gutters and p_row_gutters[0][0] == 0 else 0)
    p_bottom = row_top + (p_row_gutters[-1][0] if p_row_gutters and p_row_gutters[-1][1] == ph - 1 else ph)

    if p_bottom <= p_top or content_right <= panel_left:
        # Safe geometric fallback
        return (int(w * 2 / 3), 0, w, h)

    p_top = _snap_top_to_divider(gray, panel_left, p_top, content_right)
    return (panel_left, p_top, content_right, p_bottom)


def _longest_dark_run(dark: "_np.ndarray", x0: int, x1: int) -> int:
    """Longest contiguous vertical dark run within columns [x0, x1]."""
    col = dark[:, x0:x1 + 1].any(axis=1)
    best = cur = 0
    for v in col:
        cur = cur + 1 if v else 0
        if cur > best:
            best = cur
    return best


def _span_list(mask) -> list[tuple[int, int]]:
    """Contiguous True spans of a 1-D boolean mask as (start, end) inclusive."""
    out: list[tuple[int, int]] = []
    start: int | None = None
    last = -1
    for i, v in enumerate(mask):
        last = i
        if v and start is None:
            start = i
        elif not v and start is not None:
            out.append((start, i - 1))
            start = None
    if start is not None:
        out.append((start, last))
    return out


def detect_last_panel_box_borders(strip: Image.Image) -> tuple[int, int, int, int] | None:
    """
    Border-anchored last-panel detection for bordered single-row daily strips.

    The gutter-based detector (detect_last_panel_bbox) misfires on black-and-white
    strips: panels sit on plain white paper, so nearly-white rows *inside* the
    panels pass the 92%-white test and get treated as row separators, collapsing
    the last-panel box to a sliver. Strips like that instead have crisp dark panel
    borders, so locate the last panel from those. Returns None whenever the layout
    is not clearly a bordered single-row daily, so the caller can fall back to the
    gutter method (Sundays, borderless strips, watermarked margins, ...).
    """
    gray = ImageOps.grayscale(strip.convert("RGB"))
    w, h = gray.size
    if not _HAS_NUMPY:
        return None
    dark = _np.asarray(gray) < 120
    vfrac = dark.mean(axis=0)
    # Older scans have faded borders; relax the threshold until the border
    # columns hug both strip edges (guards against mistaking content for borders).
    vspans: list[tuple[int, int]] = []
    for th in (0.85, 0.6, 0.45):
        cand = _span_list(vfrac > th)
        if (len(cand) >= 3 and cand[0][0] <= 0.05 * w
                and cand[-1][1] >= w - 1 - 0.05 * w):
            # the last gap between borders must be a plausible panel width;
            # otherwise this threshold is missing an interior border
            gap = cand[-1][0] - cand[-2][1]
            if 0.10 * w <= gap <= 0.55 * w:
                vspans = cand
                break
    if not vspans:
        return None  # no clear panel-border column structure
    # The second-to-last border span is normally the last panel's left border,
    # but interior panel structure (double borders, tall speech-bubble edges,
    # watermark divider lines) can also produce long dark spans. True panel
    # borders run (nearly) the full height of the strip; stray interior lines
    # do not. Try the walk-back-verified border first, then the v1 choice,
    # and keep whichever left border passes the remaining geometry checks.
    right = vspans[-1][1]
    left_idx = -2
    while (left_idx > -len(vspans)
           and _longest_dark_run(dark, vspans[left_idx][0], vspans[left_idx][1])
           < 0.90 * h):
        left_idx -= 1
    left_candidates: list[int] = []
    if left_idx > -len(vspans) and (right - vspans[left_idx][0]) <= 0.55 * w:
        left_candidates.append(vspans[left_idx][0])
    if vspans[-2][0] not in left_candidates:
        left_candidates.append(vspans[-2][0])

    for left in left_candidates:
        if right - left < 0.12 * w:
            continue
        sub = dark[:, left:right + 1]
        hfrac = sub.mean(axis=1)
        hspans = _span_list(hfrac > 0.8) or _span_list(hfrac > 0.55)
        if not hspans:
            continue
        top, bottom = hspans[0][0], hspans[-1][1]
        if top > 0.08 * h or bottom < h - 1 - 0.08 * h:
            continue  # panel borders don't hug the strip edges -> not a plain daily
        # A multi-row layout would show interior border spans around mid-height;
        # ignore stray thin content lines elsewhere (signatures, floor bands, etc.).
        interior_rows = [
            s for s in hspans[1:-1]
            if 0.25 * h <= (s[0] + s[1]) / 2 <= 0.75 * h
        ]
        if len(interior_rows) >= 2:
            continue  # stacked rows -> let the gutter method handle it
        if bottom - top < 0.3 * h:
            continue
        return (left, top, right + 1, bottom + 1)
    return None


def _content_bbox(im: Image.Image) -> tuple[int, int, int, int]:
    """Bounding box of non-white content in a master, with a 2px safety pad.

    Masters carry white margins (e.g. the square master has ~46px above the
    BURP text and below the art). Cropping to this box before fitting lets the
    art fill the panel instead of shrinking around dead space, and protects
    the art from cover-crops that amputate the text (QA round 4: strips with
    1.33-1.40 aspect boxes cut the BURP lettering in half).
    """
    if _HAS_NUMPY:
        a = _np.asarray(im.convert("L"))
        rows = _np.where((a < 235).mean(axis=1) > 0.004)[0]
        cols = _np.where((a < 235).mean(axis=0) > 0.004)[0]
    else:
        rows = cols = None
    if rows is None or len(rows) == 0 or len(cols) == 0:
        return (0, 0, im.width, im.height)
    w, h = im.width, im.height
    x0 = max(0, int(cols[0]) - 2)
    y0 = max(0, int(rows[0]) - 2)
    x1 = min(w, int(cols[-1]) + 3)
    y1 = min(h, int(rows[-1]) + 3)
    return (x0, y0, x1, y1)



def load_masters(masters_dir: Path) -> list[tuple[float, Image.Image, tuple[int, int, int, int]]]:
    """Load masters; return [(content_aspect, image, content_bbox)] sorted.

    Selection uses the CONTENT aspect (after trimming white margins), not the
    canvas aspect, so e.g. a 1.6-aspect box no longer grabs the wide master
    whose framed art only fills its top half.
    """
    masters: list[tuple[float, Image.Image, tuple[int, int, int, int]]] = []
    if masters_dir is None:
        return masters
    for p in sorted(Path(masters_dir).glob("master_*.png")):
        try:
            im = Image.open(p).convert("RGBA")
        except Exception:
            continue
        w, h = im.size
        bb = _content_bbox(im)
        cw, ch = bb[2] - bb[0], bb[3] - bb[1]
        masters.append(((cw / ch) if ch else 1.0, im, bb))
    return masters



def fit_master_to_box(masters, target_w: int, target_h: int,
                      fill: tuple[int, int, int] = (255, 255, 255),
                      report: dict | None = None) -> Image.Image | None:
    """Fit the nearest-aspect master's CONTENT into the target box.

    Content-aware contain fit (QA round 5 rewrite, replaces cover-crop +
    29%-loss fallback):
      1. pick the master whose CONTENT aspect is nearest the box aspect;
      2. trim the master to its non-white content bbox (dead margins removed,
         so the art fills the panel instead of floating in white);
      3. uniform scale to contain inside the box — the content always fills
         one full dimension, leftover space is padded white and blends into
         the panel background. Art is NEVER cropped: round 4 found cover
         crops amputating the BURP lettering (boxes 1.33-1.40 aspect) while
         untrimmed contain fits shrank the art to ~70% fill (boxes >= 1.41).
    The uniform scale preserves aspect exactly — never a stretch (panel-fit
    rule). Slight upscaling (~1.1x) of trimmed content is allowed.
    """
    if not masters:
        return None
    target_aspect = target_w / target_h if target_h else 1.0
    _, im, bb = min(masters, key=lambda t: abs(t[0] - target_aspect))
    content = im.crop(bb)
    cw, ch = content.size
    s = min(target_w / cw, target_h / ch)
    nw, nh = max(1, int(round(cw * s))), max(1, int(round(ch * s)))
    small = content.resize((nw, nh), _RESAMPLE)
    canvas = Image.new("RGBA", (target_w, target_h), fill + (255,))
    canvas.paste(small, ((target_w - nw) // 2, (target_h -nh) // 2), small)
    if report is not None:
        report["fill"] = round(max(nw / target_w, nh / target_h), 3)
        if s > 1.0:
            report["upscale"] = round(s, 3)
    return canvas



# Manual last-panel boxes for special layouts that defeat both automatic
# detectors. Boxes were measured from the raw scans pixel-by-pixel and
# visually verified against the raw strip. Keys are YYYY-MM-DD.
#   1978-06-21  bubble text lines in panel 3 made the border detector reject
#               its own (correct) box -> gutter method grabbed panels 2+3.
#   2002-12-23  Christmas layout: the snow bank reads as a 92%-white row, so
#               the gutter method treated the bottom margin as a second row.
#   2003-05-26  same signature: the white band above the bushes was taken as
#               a row separator -> sliver box under the last panel.
#   2014-05-25  vertical webcomic stack; gutter method latched onto a white
#               column inside the last panel instead of the panel edges.
MANUAL_LAST_PANEL_BOXES: dict[str, tuple[int, int, int, int]] = {
    "1978-06-21": (397, 2, 599, 177),
    "2002-12-23": (594, 2, 847, 228),
    "2003-05-26": (599, 2, 875, 232),
    "2014-05-25": (0, 1557, 360, 1799),
}

# Manual boundary answers from qa_boundary review rounds (see
# scripts/legacy/ingest_boundary_marks.py) take precedence over the hardcoded
# table above.
import json as _json
_overrides_path = Path(__file__).resolve().parent / "boundary_overrides.json"
if _overrides_path.exists():
    try:
        for _d, _b in _json.loads(_overrides_path.read_text(encoding="utf-8")).items():
            if "##note" in _d:  # reference notes, not boxes
                continue
            MANUAL_LAST_PANEL_BOXES[_d] = tuple(_b)
    except (ValueError, OSError):
        pass



def replace_last_panel(strip_path: Path, replacement_panel: Image.Image, out_path: Path,
                       masters: list[tuple[float, Image.Image]] | None = None,
                       qa_log: Path | None = None) -> None:
    """Replace the last panel of strip_path with replacement_panel and save to out_path."""
    with Image.open(strip_path) as im:
        base = im.convert("RGBA")

    dmatch = DATE_RE.search(strip_path.stem)
    date_key = (f"{dmatch.group(1)}-{int(dmatch.group(2)):02d}-{int(dmatch.group(3)):02d}"
                if dmatch else None)
    box = MANUAL_LAST_PANEL_BOXES.get(date_key) if date_key else None
    tall = base.height > int(base.width * 1.15)
    if box is None and not tall:
        # Stacked tall strips always take the full-last-row path below.
        box = detect_last_panel_box_borders(base)
        if box is not None:
            # Validity gate: a false interior "border" (wall edge, furniture,
            # seat seam) can yield a sliver or double-width box on single-row
            # dailies (QA 2026-12-05: 2005-07-01, 2006-04-27, 1983-02-28).
            # Real bordered dailies have the last panel ~1/3 of the width and
            # span (nearly) the full height.
            bl, bt, br, bb = box
            bw = br - bl
            if bb - bt > 0.70 * base.height and not (
                    0.18 * base.width <= bw <= 0.50 * base.width):
                box = None
    if box is None:
        box = detect_last_panel_bbox(base)
    left, top, right, bottom = box

    # Guard: when the detected box runs to the canvas bottom edge, the strip's
    # dark bottom border rows would be painted over and the replacement panel
    # looks cut off. Snap the bottom edge up above a contiguous dark border run.
    # A REAL border spans (nearly) the full strip width and is near-black.
    # QA 2026-12-06: the old in-panel-only gray<120 test also matched dark
    # floor ARTWORK (purple floors, green lawns), snapping the box up and
    # exposing the original floor band below the replacement
    # (2015-05-04, 2015-05-09).
    if bottom >= base.height and _HAS_NUMPY:
        gray_np = _np.asarray(ImageOps.grayscale(base.convert("RGB")))
        row_dark = (gray_np < 60).mean(axis=1)
        y = base.height - 1
        while y > base.height - 9 and y >= top and row_dark[y] >= 0.9:
            y -= 1
        if y + 1 > top and y + 1 < bottom:
            bottom = y + 1

    target_w = max(1, right - left)
    target_h = max(1, bottom - top)

    report: dict = {}
    # White fill: the master art has a white background, so the contain-fit
    # padding blends seamlessly into it (sampling the old panel's colors
    # produced jarring bars, e.g. purple door pixels on 2013-01-20).
    fitted = (fit_master_to_box(masters, target_w, target_h, report=report)
              if masters else None)
    if fitted is None:
        fitted = replacement_panel.convert("RGBA").resize((target_w, target_h), _RESAMPLE)
    if qa_log is not None and report.get("upscale", 0) > 1.35:
        try:
            with open(qa_log, "a", encoding="utf-8") as fh:
                fh.write(f"{out_path.name}\tbox={left},{top},{right},{bottom}\t"
                         f"target={target_w}x{target_h}\tupscale={report['upscale']}\n")
        except OSError:
            pass
    base.paste(fitted, (left, top), fitted)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.suffix.lower() in {".jpg", ".jpeg"}:
        base.convert("RGB").save(out_path, quality=92)
    else:
        base.save(out_path)



def extract_date(path: Path) -> tuple[int, int, int] | None:
    """Extract (year, month, day) from filename or parent path."""
    match = DATE_RE.search(path.stem) or DATE_RE.search(str(path))
    if not match:
        return None
    y, m, d = int(match.group(1)), int(match.group(2)), int(match.group(3))
    if 1978 <= y <= 2099 and 1 <= m <= 12 and 1 <= d <= 31:
        return (y, m, d)
    return None



def iter_strip_files(input_dir: Path) -> Iterable[Path]:
    for p in sorted(input_dir.rglob("*")):
        if p.is_file() and p.suffix.lower() in IMAGE_EXTS:
            yield p



def process_strips(source_files: list[Path], panel_img: Image.Image, output_dir: Path,
                   masters: list[tuple[float, Image.Image]] | None = None,
                   reprocess: bool = False) -> int:
    """Process strips; return count. Skips files already processed (resume-safe)
    unless reprocess=True, which rebuilds every strip from _raw sources."""
    n = 0
    seen_dates: dict[str, int] = {}
    if not reprocess:
        for p in sorted(output_dir.glob("[0-9][0-9][0-9][0-9]/strips/*.png")):
            seen_dates[p.name] = seen_dates.get(p.name, 0) + 1
    for idx, src in enumerate(source_files, start=1):
        parsed = extract_date(src)
        if parsed:
            y, m, d = parsed
        else:
            y, m, d = 1978, 6, idx
        out_name = f"{y}-{m:02d}-{d:02d}.png"
        if out_name in seen_dates:
            k = seen_dates[out_name] + 1
            cand = f"{y}-{m:02d}-{d:02d}_{k}.png"
            if (output_dir / f"{y}" / "strips" / cand).exists():
                continue
            out_name = cand
            seen_dates[f"{y}-{m:02d}-{d:02d}.png"] += 1
        else:
            seen_dates[out_name] = 1
        out_img_path = output_dir / f"{y}" / "strips" / out_name
        if out_img_path.exists() and not reprocess:
            continue
        replace_last_panel(src, panel_img, out_img_path, masters)
        n += 1
    return n
