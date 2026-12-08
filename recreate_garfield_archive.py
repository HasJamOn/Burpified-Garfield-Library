#!/usr/bin/env python3
"""
Recreate a Petr Zika-style Garfield comics archive (year/month HTML pages)
with the last panel of every strip replaced by the burp punchline panel image.

Usage:
  1. Process a local directory of comic strips (e.g. YYYY-MM-DD.png/gif/jpg):
       python3 recreate_garfield_archive.py --input-dir ./strips --panel image_274008.png --output-dir ./archive

  2. Or fetch a specific year/month from an online archive and process it locally:
       python3 recreate_garfield_archive.py --fetch-year 1990 --fetch-month 1 --panel image_274008.png --output-dir ./archive
"""

from __future__ import annotations

import argparse
import calendar
import html
import re
import struct
import sys
import time
from collections import defaultdict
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


def fetch_site_years() -> list[int]:
    """DEPRECATED: network fetching of original strips was removed.

    This repository intentionally does not ship code that downloads the
    copyrighted originals. To rebuild the archive, supply the source strips
    locally (see --input-dir) and this script will transform them.
    """
    raise SystemExit(
        "Fetching original strips is not supported in this repository.\n"
        "Provide transformed-source strips via --input-dir instead."
    )


def fetch_month_strips(year: int, month: int, raw_dir: Path, delay: float = 0.5) -> list[Path]:
    """DEPRECATED: see fetch_site_years()."""
    raise SystemExit(
        "Fetching original strips is not supported in this repository.\n"
        "Provide transformed-source strips via --input-dir instead."
    )


SITE_HEADER_CSS = """
    .site-header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 0.75rem 1rem; padding: 0.75rem 1rem; margin-bottom: 1.5rem;
      background: #fff; border: 1px solid #ddd; border-radius: 10px;
      box-shadow: 0 1px 3px rgba(0,0,0,.05);
    }
    .site-header .brand {
      font-weight: bold; font-size: 1.05rem; color: #222; text-decoration: none;
    }
    .site-header .brand:hover { color: #1565c0; }
    .site-header .nav-links {
      display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem 0.75rem;
    }
    .site-header .nav-links a {
      color: #0645ad; text-decoration: none; padding: 0.32rem 0.6rem; border-radius: 6px; font-size: 0.94rem;
    }
    .site-header .nav-links a:hover { background: #eef4ff; }
    .site-header .nav-links a.active { font-weight: bold; background: #eef4ff; color: #0b3c91; }
    .site-header .nav-links a.nav-cta {
      color: #fff; font-weight: bold; padding: 0.42rem 0.9rem; border-radius: 8px;
      background: linear-gradient(180deg, #2176d2, #1565c0);
      box-shadow: 0 2px 5px rgba(21,101,192,.28);
      transition: transform .08s ease, filter .12s ease;
    }
    .site-header .nav-links a.nav-cta:hover {
      background: linear-gradient(180deg, #2176d2, #1565c0);
      filter: brightness(1.08); transform: translateY(-1px);
    }
""".strip("\n")


# Hall of Burp (archive index): compact live leaderboards fed by the shared
# Worker tally via assets/js/voting-client.js. Kept as plain (non-f-string)
# constants so the JS/CSS braces need no doubling, and interpolated into the
# index template below. Dark-mode overrides live in assets/css/theme.css.
HALL_CSS = """
    .hall { margin-top: 1.8rem; }
    .hall-note { color: #555; font-size: 0.92rem; margin: 0 0 0.8rem; }
    .hall-boards { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.9rem; }
    .hall-board { background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 0.9rem 1rem; }
    .hall-board h3 { margin: 0 0 0.5rem; font-size: 0.85rem; letter-spacing: 0.05em; text-transform: uppercase; color: #b00; }
    .hall-board ol { margin: 0; padding-left: 1.3rem; font-size: 0.92rem; line-height: 1.75; }
    .hall-board li span { color: #777; }
""".strip("\n")

HALL_SCRIPT = r"""
// Hall of Burp: compact top-5 leaderboards on the archive index, fed by the
// shared Worker tally (assets/js/voting-client.js). Entries link to the
// strip's month page anchor (YYYY/YYYY-MM.html#YYYY-MM-DD), same deep-link
// pattern as the full boards on burp.html. Error/unavailable states render
// a visible message - never a silently empty list.
(function () {
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function row(s, tail) {
    var d = /^\d{4}-\d{2}-\d{2}$/.test(s.date) ? s.date : "";
    var label = d ? '<a href="' + d.slice(0, 4) + "/" + d.slice(0, 7) + '.html#' + d + '">' + d + "</a>" : esc(String(s.date || ""));
    return "<li>" + label + " <span>&middot; " + tail + "</span></li>";
  }
  function rowsOf(d) {
    if (!d || !d.ok) return null;
    var b = d.board || d.rows || d.items;
    return Array.isArray(b) ? b : null;
  }
  function render(id, rows, emptyMsg, fmt) {
    var el = $(id);
    if (!el) return;
    if (rows === null) { el.innerHTML = "<li>unavailable right now &mdash; try reloading.</li>"; return; }
    if (!rows.length) { el.innerHTML = "<li>" + emptyMsg + "</li>"; return; }
    el.innerHTML = rows.slice(0, 5).map(fmt).join("");
  }
  function byCount(field) {
    return function (a, b) {
      var c = (b[field] || 0) - (a[field] || 0);
      return c !== 0 ? c : String(a.date).localeCompare(String(b.date));
    };
  }
  function tail(s) { return "Haha " + (s.haha || 0) + " &middot; No " + (s.no || 0); }
  function load() {
    if (!window.BurpSync || !BurpSync.leaderboard) {
      render("hallHaha", null); render("hallNo", null); render("hallElo", null);
      return;
    }
    BurpSync.leaderboard("burp").then(function (d) {
      var rows = rowsOf(d);
      if (rows === null) { render("hallHaha", null); render("hallNo", null); return; }
      var hahas = rows.filter(function (s) { return (s.haha || 0) > 0; }).sort(byCount("haha"));
      var nos = rows.filter(function (s) { return (s.no || 0) > 0; }).sort(byCount("no"));
      render("hallHaha", hahas, "no Hahas yet &mdash; cast the first vote!", function (s) { return row(s, tail(s)); });
      render("hallNo", nos, "no Nos yet &mdash; cast the first vote!", function (s) { return row(s, tail(s)); });
    }).catch(function () { render("hallHaha", null); render("hallNo", null); });
    BurpSync.leaderboard("elo").then(function (d) {
      render("hallElo", rowsOf(d), "no duels yet", function (s) {
        return row(s, s.elo + " Elo (" + (s.wins || 0) + "&ndash;" + (s.losses || 0) + ")");
      });
    }).catch(function () { render("hallElo", null); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load);
  else load();
})();
""".strip("\n")


def site_header(home_rel: str, active: str = "") -> str:
    """Shared top navigation header highlighting Burp vs. Burp across all pages."""
    def cls(name: str, extra: str = "") -> str:
        parts = [extra] if extra else []
        if active == name:
            parts.append("active")
        return f' class="{" ".join(parts)}"' if parts else ""

    def cur(name: str) -> str:
        return ' aria-current="page"' if active == name else ""

    return f"""<header class="site-header">
    <a class="brand" href="{home_rel}index.html">Burpified Garfield Library</a>
    <nav class="nav-links" aria-label="Primary navigation">
      <a href="{home_rel}index.html"{cls("index")}{cur("index")}>Archive Index</a>
      <a href="{home_rel}burp.html" class="nav-cta"{cur("burp")}>Burp vs. Burp</a>
      <a href="{home_rel}privacy.html"{cls("privacy")}{cur("privacy")}>Privacy</a>
      <a href="{home_rel}copyright.html"{cls("copyright")}{cur("copyright")}>Copyright</a>
      <a href="{home_rel}behind-the-burps.html"{cls("behind")}{cur("behind")}>Behind the Burps</a>
    </nav>
  </header>"""


def site_footer(home_rel: str) -> str:
    """Prominent footer with Copyright & Takedown link (home_rel: path prefix to site root)."""
    return f"""<footer style="margin-top: 3rem; padding: 1.25rem 1rem; border-top: 3px solid #b00; background: #fff; text-align: center;">
    <strong style="font-size: 1.05rem;"><a href="{home_rel}copyright.html" style="color: #b00;">Copyright &amp; Takedown</a></strong>
    <br><span style="color: #555; font-size: 0.85rem;">Garfield &copy; Jim Davis / Paws, Inc. Strips shown in altered/transformative form.</span>
    <span style="display: block; margin-top: 0.4rem; color: #555; font-size: 0.85rem;"><a href="{home_rel}copyright.html">Rights &amp; removal info</a> &middot; <a href="{home_rel}privacy.html">Privacy</a> &middot; <a href="{home_rel}index.html">Archive Index</a> &middot; <a href="{home_rel}burp.html">Burp vs. Burp</a> &middot; <a href="{home_rel}behind-the-burps.html">Behind the Burps</a></span>
    <div id="vote-breakdown" class="vote-breakdown" data-vote-breakdown></div>
  </footer>"""


# Shared per-strip "Does it Burp?" voting script (plain string: single braces OK).
# Uses localStorage key "doesItBurp.v1" so month pages and burp.html share votes.
# The month pages no longer carry a bespoke voting script: the shared
# "Does it burp?" widget lives in assets/js/voting-client.js (markup contract
# .burp[data-id] > .burp-q + .ha + .no + .burp-tally), which binds every
# widget at boot, paints local state, repaints from shared counts, and runs
# the server-first vote flow. Kept as an empty constant so the template
# reference stays valid.
BURP_MONTH_SCRIPT = ""


def build_copyright_page(output_dir: Path) -> None:
    """Write the standalone Copyright & Takedown page."""
    page = f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Copyright &amp; Takedown</title>
  <style>
    body {{ font-family: Georgia, serif; max-width: 960px; margin: 2rem auto; padding: 0 1rem; background: #fafafa; color: #222; line-height: 1.55; }}
{SITE_HEADER_CSS}
    main {{ background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 1.5rem; }}
    h1 {{ color: #b00; margin-top: 0; }}
    .box {{ background: #fff8f8; border: 1px solid #e5b4b4; padding: 1rem; margin: 1rem 0; }}
  </style>
</head>
<body>
  {site_header('', active='copyright')}
  <main class="doc">
  <h1>Copyright &amp; Takedown</h1>
  <p><strong>Garfield and all related characters, strips, names, and artwork are &copy; Jim Davis / Paws, Inc.</strong> (distributed via GoComics and others). This site claims no ownership over the original strips.</p>
  <p>This archive is a <strong>transformative, non-commercial project</strong>: the last panel of every strip is replaced with an existing original <em>Garfield</em> first panel used as the burp punchline bit, keeping the strip's overall layout and panel flow intact. The replacement repurposes existing artwork for commentary/parody purposes, and this site claims no ownership over any panel shown.</p>
  <div class="box">
    <h2>Requesting removal</h2>
    <p>If you are a rights holder (or their agent) and believe any content here infringes your rights, contact the site operator with:</p>
    <ol>
      <li>Identification of the copyrighted work and the allegedly infringing URL(s) on this site;</li>
      <li>Your name, relationship to the rights holder, and contact details;</li>
      <li>A good-faith statement that the use is not authorized by the copyright owner, its agent, or the law;</li>
      <li>A statement, under penalty of perjury, that your notice is accurate.</li>
    </ol>
    <p>Contact: <strong><a href="mailto:hasjamon@outlook.com">hasjamon@outlook.com</a></strong></p>
    <p>Valid requests are actioned promptly &mdash; typically by removing or further altering the identified strip(s).</p>
  </div>
  <h2>Fair use note</h2>
  <p>This project is intended as commentary/parody. If you reuse these altered strips, credit the original creators and this project, keep use non-commercial, and consider seeking your own legal advice.</p>
  <h2>License for this site's code</h2>
  <p>The original source code, build scripts, site templates, and Cloudflare Worker code for this project are licensed under the <strong>Open Works NAP License</strong> (see the <code>LICENSE</code> file in the repository root). Garfield and all related characters, names, and underlying comic strip artwork remain &copy; Jim Davis / Paws, Inc.</p>
  </main>
  {site_footer('')}
</body>
</html>
"""
    (output_dir / "copyright.html").write_text(page, encoding="utf-8")


def build_burp_page(output_dir: Path, entries: dict[tuple[int, int], list[tuple[int, str]]]) -> None:
    """Write burp.html: Burp vs. Burp matchup voting with stats + leaderboard (localStorage)."""
    import json as _json

    strips: list[dict[str, str]] = []
    for (y, m), days in sorted(entries.items()):
        for d, rel in sorted(days):
            stem = Path(rel).stem  # unique even for duplicate-date _N suffixes
            label = f"{y}-{m:02d}-{d:02d}"
            extra = stem[len(f"{y}-{m:02d}-{d:02d}"):]
            if extra:
                label += f" ({extra.lstrip('_')})"
            strips.append({"id": stem, "src": f"{y}/{rel}", "label": label})
    data_json = _json.dumps(strips)

    page = f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Burp vs. Burp</title>
  <style>
    body {{ font-family: Georgia, serif; max-width: 1100px; margin: 2rem auto; padding: 0 1rem; background: #fafafa; color: #222; }}
    nav {{ margin-bottom: 1rem; }}
    h1 {{ margin-bottom: 0.1rem; }}
    .subtitle {{ color: #555; margin-bottom: 1rem; }}
    .arena {{ display: grid; grid-template-columns: 1fr auto 1fr; gap: 1rem; align-items: stretch; margin: 1rem 0; }}
    @media (max-width: 700px) {{ .arena {{ grid-template-columns: 1fr; }} .vs {{ padding: 0; }} }}
    .card {{ background: #fff; border: 2px solid #ddd; border-radius: 8px; padding: 1rem; text-align: center; }}
    .card img {{ max-width: 100%; height: auto; display: block; margin: 0 auto 0.5rem; cursor: pointer; }}
    .rec {{ color: #555; font-size: 0.9rem; margin: 0.25rem 0 0.75rem; }}
    .vote {{ font-size: 1.1rem; padding: 0.6rem 1.4rem; border: none; border-radius: 6px; background: #b00; color: #fff; cursor: pointer; }}
    .vote:hover {{ background: #d11; }}
    .vs {{ align-self: center; font-size: 2rem; font-weight: bold; color: #b00; padding: 0 0.5rem; }}
    .controls {{ text-align: center; margin: 1rem 0; }}
    .controls button {{ font-size: 1rem; padding: 0.5rem 1.2rem; border-radius: 6px; border: 1px solid #aaa; background: #fff; cursor: pointer; margin: 0 0.3rem; }}
    .stats {{ display: flex; flex-wrap: wrap; gap: 0.6rem; margin: 1rem 0; }}
    .stat {{ background: #fff; border: 1px solid #ddd; border-radius: 6px; padding: 0.6rem 1rem; }}
    .stat b {{ font-size: 1.3rem; }}
    .boards {{ display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1rem; }}
    .board {{ background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 1rem; }}
    .board h3 {{ margin-top: 0; }}
    .board ol {{ padding-left: 1.4rem; margin: 0; }}
    .board li {{ margin: 0.3rem 0; font-size: 0.92rem; }}
    .board img {{ max-width: 100%; height: auto; }}
    #toast {{ text-align: center; min-height: 1.6em; font-weight: bold; color: #0645ad; }}
    kbd {{ background: #eee; border: 1px solid #ccc; border-radius: 3px; padding: 0 0.3em; }}
  </style>
</head>
<body>
  <nav><a href="index.html">Archive Index</a> &middot; <a href="copyright.html">Copyright &amp; Takedown</a></nav>
  <h1>Burp vs. Burp</h1>
  <p class="subtitle">Two random burpified strips enter. You pick the winner. Keys: <kbd>1</kbd> / <kbd>2</kbd> vote, <kbd>space</kbd> skip. Votes live in this browser only.</p>
  <div id="toast"></div>
  <div class="arena">
    <div class="card" id="card0"><h2 id="label0"></h2><img id="img0" alt=""><p class="rec" id="rec0"></p><button class="vote" id="vote0">Vote left (<kbd>1</kbd>)</button></div>
    <div class="vs">VS</div>
    <div class="card" id="card1"><h2 id="label1"></h2><img id="img1" alt=""><p class="rec" id="rec1"></p><button class="vote" id="vote1">Vote right (<kbd>2</kbd>)</button></div>
  </div>
  <div class="controls">
    <button id="skip">Skip matchup (space)</button>
    <button id="reset">Reset my votes</button>
  </div>
  <h2>My stats</h2>
  <div class="stats">
    <div class="stat"><b id="stStrips"></b><br>strips in arena</div>
    <div class="stat"><b id="stBouts"></b><br>my matchups judged</div>
    <div class="stat"><b id="stRated"></b><br>strips I've rated</div>
  </div>
  <h2>Leaderboard (my votes)</h2>
  <div class="boards">
    <div class="board"><h3>Most wins</h3><ol id="boardWins"></ol></div>
    <div class="board"><h3>Best win rate (min 3 bouts)</h3><ol id="boardRate"></ol></div>
    <div class="board"><h3>Most battle-tested</h3><ol id="boardBouts"></ol></div>
  </div>
  {site_footer('')}
<script>
const STRIPS = {data_json};
const KEY = "burpVsBurp.v1";
let store = {{bouts: 0, v: {{}}}};
try {{ const s = JSON.parse(localStorage.getItem(KEY)); if (s && s.v) store = s; }} catch (e) {{}}
const save = () => {{ try {{ localStorage.setItem(KEY, JSON.stringify(store)); }} catch (e) {{}} }};
const rec = id => store.v[id] || [0, 0];
const boutsOf = id => rec(id)[0] + rec(id)[1];
const rateOf = id => {{ const [w, l] = rec(id); return (w + l) ? w / (w + l) : 0; }};
const fmtRec = id => {{ const [w, l] = rec(id); return w + l ? `${{w}}W–${{l}}L (${{Math.round(rateOf(id) * 100)}}%)` : "unrated — be the first judge!"; }};
let cur = [-1, -1];
function pick() {{
  if (STRIPS.length < 2) return;
  let a = Math.floor(Math.random() * STRIPS.length), b = a;
  while (b === a) b = Math.floor(Math.random() * STRIPS.length);
  cur = [a, b];
  render();
}}
function render() {{
  [0, 1].forEach(i => {{
    const s = STRIPS[cur[i]];
    document.getElementById("img" + i).src = s.src;
    document.getElementById("img" + i).alt = "Burpified Garfield " + s.label;
    document.getElementById("label" + i).textContent = s.label;
    document.getElementById("rec" + i).textContent = fmtRec(s.id);
  }});
  renderStats();
}}
function renderStats() {{
  document.getElementById("stStrips").textContent = STRIPS.length;
  document.getElementById("stBouts").textContent = store.bouts;
  document.getElementById("stRated").textContent = Object.keys(store.v).length;
  const rated = Object.keys(store.v);
  const byWins = [...rated].sort((a, b) => rec(b)[0] - rec(a)[0]).slice(0, 10);
  const byRate = rated.filter(id => boutsOf(id) >= 3).sort((a, b) => rateOf(b) - rateOf(a) || rec(b)[0] - rec(a)[0]).slice(0, 10);
  const byBouts = [...rated].sort((a, b) => boutsOf(b) - boutsOf(a)).slice(0, 10);
  const li = (id, extra) => {{
    const s = STRIPS.find(x => x.id === id);
    const name = s ? s.label : id;
    const src = s ? s.src : "";
    return `<li><a href="${{src}}">${{name}}</a> — ${{extra}}</li>`;
  }};
  document.getElementById("boardWins").innerHTML = byWins.map(id => li(id, rec(id)[0] + " wins")).join("") || "<li>No votes yet.</li>";
  document.getElementById("boardRate").innerHTML = byRate.map(id => li(id, Math.round(rateOf(id) * 100) + "% (" + rec(id)[0] + "W–" + rec(id)[1] + "L)")).join("") || "<li>Needs 3+ bouts.</li>";
  document.getElementById("boardBouts").innerHTML = byBouts.map(id => li(id, boutsOf(id) + " bouts")).join("") || "<li>No votes yet.</li>";
}}
const toast = msg => {{ const t = document.getElementById("toast"); t.textContent = msg; }};
function vote(i) {{
  const w = STRIPS[cur[i]], l = STRIPS[cur[1 - i]];
  const rw = rec(w.id); store.v[w.id] = [rw[0] + 1, rw[1]];
  const rl = rec(l.id); store.v[l.id] = [rl[0], rl[1] + 1];
  store.bouts++;
  save();
  toast(`${{w.label}} beats ${{l.label}}!`);
  pick();
}}
document.getElementById("vote0").onclick = () => vote(0);
document.getElementById("vote1").onclick = () => vote(1);
document.getElementById("img0").onclick = () => vote(0);
document.getElementById("img1").onclick = () => vote(1);
document.getElementById("skip").onclick = () => {{ toast("Skipped."); pick(); }};
document.getElementById("reset").onclick = () => {{ if (confirm("Erase all your Burp vs. Burp votes in this browser?")) {{ store = {{bouts: 0, v: {{}}}}; save(); render(); toast("Votes reset."); }} }};
document.addEventListener("keydown", e => {{
  if (e.key === "1") vote(0);
  else if (e.key === "2") vote(1);
  else if (e.key === " " || e.key === "n") {{ e.preventDefault(); pick(); }}
}});
pick();
</script>
</body>
</html>
"""
    (output_dir / "burp.html").write_text(page, encoding="utf-8")


def build_archive_html(output_dir: Path, entries: dict[tuple[int, int], list[tuple[int, str]]]) -> None:
    """Generate Petr Zika-style minimalist index.html and YYYY-MM.html pages."""
    years = sorted({y for (y, _m) in entries})
    end_year = max([2026] + years + [__import__("datetime").date.today().year])
    year_links = []
    for y in range(1978, end_year + 1):
        months_for_y = sorted({m for (yr, m) in entries if yr == y})
        if months_for_y:
            first_m = months_for_y[0]
            year_links.append(f'<a href="{y}/{y}-{first_m:02d}.html">{y}</a>')
        else:
            year_links.append(f'<span class="empty">{y}</span>')

    total_strips = sum(len(v) for v in entries.values())
    index_html = f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Burpified Garfield comics archive (Last Panel Replaced)</title>
  <style>
    body {{ font-family: Georgia, serif; max-width: 960px; margin: 2rem auto; padding: 0 1rem; background: #fafafa; color: #222; }}
{SITE_HEADER_CSS}
    h1 {{ margin-bottom: 0.25rem; }}
    .subtitle {{ color: #555; margin-bottom: 1.25rem; }}
    .feature-banner {{
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 1rem;
      background: #fff; border: 1px solid #d6e4f7; border-left: 5px solid #1565c0;
      border-radius: 10px; padding: 1.15rem 1.35rem; margin: 0 0 1.6rem;
      box-shadow: 0 2px 8px rgba(21,101,192,.08);
    }}
    .feature-badge {{
      display: inline-block; font-size: 0.72rem; font-weight: bold; letter-spacing: 0.06em;
      text-transform: uppercase; color: #1565c0; background: #e8f1fd;
      padding: 0.18rem 0.5rem; border-radius: 999px; margin-bottom: 0.35rem;
    }}
    .feature-banner h2 {{ margin: 0 0 0.25rem; font-size: 1.25rem; color: #1a1a1a; }}
    .feature-banner p {{ margin: 0; color: #555; font-size: 0.95rem; max-width: 56ch; line-height: 1.45; }}
    .feature-cta {{
      display: inline-block; color: #fff; text-decoration: none; font-weight: bold; font-size: 1rem;
      padding: 0.72rem 1.25rem; border-radius: 9px; white-space: nowrap;
      background: linear-gradient(180deg, #2176d2, #1565c0);
      box-shadow: 0 2px 6px rgba(21,101,192,.3);
      transition: transform .08s ease, filter .12s ease;
    }}
    .feature-cta:hover {{ filter: brightness(1.08); transform: translateY(-1px); }}
    .section-title {{ font-size: 1.05rem; margin: 0 0 0.65rem; color: #333; }}
    .years {{ display: flex; flex-wrap: wrap; gap: 0.6rem; line-height: 1.8; }}
    .years a {{ padding: 0.25rem 0.55rem; background: #fff; border: 1px solid #ccc; text-decoration: none; color: #0645ad; border-radius: 3px; }}
    .years a:hover {{ background: #eef4ff; border-color: #9dc0f0; }}
    .years .empty {{ padding: 0.25rem 0.55rem; color: #aaa; border: 1px solid #eee; border-radius: 3px; }}
{HALL_CSS}
  </style>
</head>
<body>
  {site_header('', active='index')}
  <main>
  <h1>Burpified Garfield comics archive</h1>
  <p class="subtitle">Organized by year and month ({total_strips:,} strips &mdash; every strip's last panel replaced).</p>
  <section class="feature-banner" aria-label="Featured: Burp vs. Burp">
    <div>
      <span class="feature-badge">1v1 Comic Strip Duel &middot; Live Shared Elo</span>
      <h2>Burp vs. Burp Arena</h2>
      <p>Two random burpified Garfield strips go head-to-head. Vote for the funnier strip.</p>
    </div>
    <a class="feature-cta" href="burp.html">Play Burp vs. Burp &rarr;</a>
  </section>
  <h2 class="section-title">Browse by Year</h2>
  <div class="years">
    {' '.join(year_links)}
  </div>
  <section class="hall" aria-label="Hall of Burp">
    <h2 class="section-title">Hall of Burp</h2>
    <p class="hall-note">Live standings from the shared vote tally &mdash; <a href="burp.html">full boards on Burp vs. Burp &rarr;</a></p>
    <div class="hall-boards">
      <div class="hall-board">
        <h3>Most Hahas</h3>
        <ol id="hallHaha"><li>loading&hellip;</li></ol>
      </div>
      <div class="hall-board">
        <h3>Most Nos</h3>
        <ol id="hallNo"><li>loading&hellip;</li></ol>
      </div>
      <div class="hall-board">
        <h3>Top Elo</h3>
        <ol id="hallElo"><li>loading&hellip;</li></ol>
      </div>
    </div>
  </section>
  </main>
  {site_footer('')}
  <script src="../assets/js/voting-client.js" defer></script>
  <script src="../assets/js/vote-breakdown.js" defer></script>
  <script>
{HALL_SCRIPT}
</script>
</body>
</html>
"""
    (output_dir / "index.html").write_text(index_html, encoding="utf-8")
    build_copyright_page(output_dir)
    v2_builder = Path(__file__).resolve().parent / "build_burp_page.py"
    if v2_builder.exists() and output_dir.resolve() == (Path(__file__).resolve().parent / "archive").resolve():
        import build_burp_page as _v2_burp
        _v2_burp.main()
    else:
        build_burp_page(output_dir, entries)

    sorted_keys = sorted(entries.keys())
    for idx, ((y, m), days) in enumerate(sorted(entries.items())):
        month_name = calendar.month_name[m]
        months_in_year = sorted({mm for (yy, mm) in entries if yy == y})
        month_nav = " | ".join(
            f'<strong>{calendar.month_abbr[mm]}</strong>' if mm == m else f'<a href="{y}-{mm:02d}.html">{calendar.month_abbr[mm]}</a>'
            for mm in months_in_year
        )
        prev_link = ""
        if idx > 0:
            py, pm = sorted_keys[idx - 1]
            prev_link = f'<a class="pager" href="../{py}/{py}-{pm:02d}.html">&larr; {calendar.month_abbr[pm]} {py}</a>'
        next_link = ""
        if idx + 1 < len(sorted_keys):
            ny, nm = sorted_keys[idx + 1]
            next_link = f'<a class="pager" href="../{ny}/{ny}-{nm:02d}.html">{calendar.month_abbr[nm]} {ny} &rarr;</a>'
        pager_html = f'<span class="month-pager">{" ".join(x for x in (prev_link, next_link) if x)}</span>' if (prev_link or next_link) else ""
        strip_lines = []
        for d, rel_img in sorted(days):
            # width/height come from the PNG header itself, so the browser
            # reserves the strip's aspect box before it loads (CLS-free).
            dims = png_dimensions(output_dir / str(y) / rel_img)
            size_attrs = f' width="{dims[0]}" height="{dims[1]}"' if dims else ""
            strip_lines.append(
                f'  <div class="strip" id="{y}-{m:02d}-{d:02d}"><h3>{y}-{m:02d}-{d:02d}</h3>'
                f'<img src="{html.escape(rel_img)}" alt="Garfield strip {y}-{m:02d}-{d:02d} (Burpified)"'
                f' loading="lazy"{size_attrs}>'
                f'<div class="burp" data-id="{html.escape(Path(rel_img).stem)}">'
                f'<em class="burp-q">Does it burp?</em> '
                f'<button class="ha" type="button" title="Haha - yes, it burps">Haha</button> '
                f'<button class="no" type="button" title="No - it does not burp">No</button> '
                f'<span class="burp-tally"></span></div></div>'
            )
        strips_html = "\n".join(strip_lines)
        page_html = f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Garfield comics - {month_name} {y}</title>
  <style>
    body {{ font-family: Georgia, serif; max-width: 960px; margin: 2rem auto; padding: 0 1rem; background: #fafafa; color: #222; }}
{SITE_HEADER_CSS}
    .month-nav {{
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 0.5rem 1rem; margin-bottom: 1.25rem; padding: 0.6rem 0.9rem;
      background: #fff; border: 1px solid #ddd; border-radius: 8px; font-size: 0.95rem;
    }}
    .month-nav a {{ color: #0645ad; text-decoration: none; }}
    .month-nav a:hover {{ text-decoration: underline; }}
    .month-pager {{ display: inline-flex; gap: 0.75rem; white-space: nowrap; }}
    .strip {{ margin-bottom: 2rem; background: #fff; padding: 1rem; border: 1px solid #ddd; border-radius: 6px; }}
    .strip h3 {{ margin: 0 0 0.5rem 0; font-size: 0.95rem; color: #555; }}
    /* width/height attributes on each <img> give browsers a native
       aspect-ratio box for lazy-loaded strips, so nothing shifts as images
       arrive; max-width keeps them responsive on narrow screens. */
    .strip img {{ max-width: 100%; height: auto; display: block; }}
    /* .burp widget styling is injected by assets/js/voting-client.js so
       every page shares one identical look. */
  </style>
</head>
<body>
  {site_header('../', active='month')}
  <nav class="month-nav" aria-label="Month navigation"><span><strong>{y}:</strong> {month_nav}</span>{pager_html}</nav>
  <main>
  <h1>{month_name} {y}</h1>
{strips_html}
  </main>
  {site_footer('../')}
{BURP_MONTH_SCRIPT}
<!-- voting-sync -->
<input type="text" id="burp-hp" name="website" value="" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;opacity:0">
<script src="../../assets/js/voting-client.js" defer></script>
<script src="../../assets/js/vote-breakdown.js" defer></script>
</body>
</html>
"""
        month_dir = output_dir / f"{y}"
        month_dir.mkdir(parents=True, exist_ok=True)
        (month_dir / f"{y}-{m:02d}.html").write_text(page_html, encoding="utf-8")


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


def rebuild_entries_from_output(output_dir: Path) -> dict[tuple[int, int], list[tuple[int, str]]]:
    """Scan processed strips and rebuild the full HTML index."""
    entries: dict[tuple[int, int], list[tuple[int, str]]] = defaultdict(list)
    for img in sorted(output_dir.glob("[0-9][0-9][0-9][0-9]/strips/*.png")):
        mm = DATE_RE.search(img.stem)
        if not mm:
            continue
        y, m, d = int(mm.group(1)), int(mm.group(2)), int(mm.group(3))
        entries[(y, m)].append((d, f"strips/{img.name}"))
    build_archive_html(output_dir, entries)
    # Keep the shared light/dark theme on every (re)generated page.
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parent / "scripts"))
        from inject_theme import inject_all
        n = inject_all(Path(__file__).resolve().parent)
        if n:
            print(f"theme injected into {n} page(s)")
    except Exception as e:  # never fail a rebuild over cosmetics
        print(f"theme injection skipped: {e}")
    return entries


def main() -> None:
    parser = argparse.ArgumentParser(description="Recreate Petr Zika-style Garfield archive with replaced last panels.")
    parser.add_argument("--panel", type=Path, help="Path to replacement last panel image (not needed with --rebuild-index).")
    parser.add_argument("--input-dir", type=Path, help="Local directory containing comic strip images.")
    parser.add_argument("--output-dir", required=True, type=Path, help="Output directory for modified strips & HTML archive.")
    parser.add_argument("--fetch-year", type=int, help="(Removed) network fetching is no longer bundled.")
    parser.add_argument("--fetch-month", type=int, help="(Removed) network fetching is no longer bundled.")
    parser.add_argument("--fetch-all", action="store_true", help="(Removed) network fetching is no longer bundled.")
    parser.add_argument("--start-year", type=int, default=None, help="With --fetch-all, first year to process.")
    parser.add_argument("--end-year", type=int, default=None, help="With --fetch-all, last year to process.")
    parser.add_argument("--skip-done-months", action="store_true",
                        help="With --fetch-all, skip months whose HTML page already lists all its strips.")
    parser.add_argument("--rebuild-index", action="store_true",
                        help="Rebuild index/month HTML from already-processed strips without reprocessing images.")
    parser.add_argument("--masters-dir", type=Path, default=None,
                        help="Directory of outpainted master panels (master_*.png). When given, the "
                             "nearest-aspect master is fitted (crop + downscale only) instead of stretching.")
    parser.add_argument("--reprocess", action="store_true",
                        help="Rebuild every strip from _raw sources (used with --input-dir pointing at _raw "
                             "or after a panel/master change), overwriting existing outputs.")
    parser.add_argument("--delay", type=float, default=0.5, help="Polite delay in seconds between downloads.")
    args = parser.parse_args()

    if not args.rebuild_index and not args.panel:
        parser.error("--panel is required unless --rebuild-index is given")

    if args.rebuild_index:
        entries_rb: dict[tuple[int, int], list[tuple[int, str]]] = defaultdict(list)
        for img in sorted((args.output_dir).glob("[0-9][0-9][0-9][0-9]/strips/*.png")):
            y, m = int(img.parent.parent.name), None
            mm = DATE_RE.search(img.stem)
            if mm:
                y, m, d = int(mm.group(1)), int(mm.group(2)), int(mm.group(3))
            else:
                continue
            entries_rb[(y, m)].append((d, f"strips/{img.name}"))
        rebuild_entries_from_output(args.output_dir)  # also re-injects the shared theme
        print(f"Rebuilt index for {sum(len(v) for v in entries_rb.values())} strip(s).")
        return

    panel_img = Image.open(args.panel).convert("RGBA")
    masters = load_masters(args.masters_dir)
    if args.masters_dir and not masters:
        print(f"Warning: --masters-dir {args.masters_dir} has no master_*.png; falling back to stretch.")
    elif masters:
        print(f"Loaded {len(masters)} master(s) from {args.masters_dir}.")
    source_files: list[Path] = []
    fetch_all_jobs: list[tuple[int, int]] = []

    if args.fetch_all:
        years = fetch_site_years()
        if args.start_year:
            years = [y for y in years if y >= args.start_year]
        if args.end_year:
            years = [y for y in years if y <= args.end_year]
        for y in years:
            for mo in range(1, 13):
                if args.skip_done_months and (args.output_dir / f"{y}" / f"{y}-{mo:02d}.html").exists():
                    print(f"Skipping {y}-{mo:02d} (page exists).")
                    continue
                fetch_all_jobs.append((y, mo))
    elif args.fetch_year and args.fetch_month:
        fetch_all_jobs.append((args.fetch_year, args.fetch_month))

    raw_dir = args.output_dir / "_raw"
    for y, mo in fetch_all_jobs:
        try:
            got = fetch_month_strips(y, mo, raw_dir, delay=args.delay)
        except SystemExit as e:
            print(f"{y}-{mo:02d}: {e}")
            continue
        except Exception as e:  # keep going across ~580 months
            print(f"{y}-{mo:02d}: failed ({type(e).__name__}: {e})")
            continue
        source_files.extend(got)
        if args.fetch_all:  # process incrementally so progress survives interruptions
            n_new = process_strips(source_files, panel_img, args.output_dir, masters, args.reprocess)
            source_files = []
            rebuild_entries_from_output(args.output_dir)
            print(f"{y}-{mo:02d}: done ({n_new} strip(s)).")

    if args.input_dir:
        source_files.extend(iter_strip_files(args.input_dir))

    if not source_files:
        if args.fetch_all:
            print("Nothing new to process (all requested months already done).")
            return
        raise SystemExit("No input strips found. Provide --input-dir, --fetch-year + --fetch-month, or --fetch-all.")

    n_new = process_strips(source_files, panel_img, args.output_dir, masters, args.reprocess)
    rebuild_entries_from_output(args.output_dir)
    print(f"Processed {n_new} new strip(s) into {args.output_dir}")


if __name__ == "__main__":
    main()