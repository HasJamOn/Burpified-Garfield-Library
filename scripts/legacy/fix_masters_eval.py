"""Fix masters after 2026-12-05 re-evaluation (local-only).

1. tall: top/bottom bands were noise (fix_tall sampled wall/table from rows
   containing BURP text / Garfield fur). Replace with per-column edge-row
   extension from the art's top/bottom rows -> seam ~0 (same recipe that
   made the square master seamless).
2. wide/ultrawide: bubble border + floorline rows touch the source left/right
   edges and got sliced at the master boundary. Extend the art edge column
   pixel across each band row -> lines continue naturally into the extension.

Run: python -I fix_masters_eval.py
"""
from pathlib import Path

import numpy as np
from PIL import Image

SRC = Image.open("last_panel.png").convert("RGB").crop((2, 2, 367, 315))
M = Path("ai_panel/masters")
sa = np.asarray(SRC)


def fit_box(tw, th):
    rw, rh = SRC.size
    s = min(tw / rw, th / rh)
    nw, nh = max(1, round(rw * s)), max(1, round(rh * s))
    return (tw - nw) // 2, (th - nh) // 2, nw, nh


def edge_extend_v(out, oy, nh, th):
    """Tall: extend art top row upward and bottom row downward, per column."""
    oa = np.asarray(out).copy()
    top_row = oa[oy, :, :]        # art's top row
    bot_row = oa[oy + nh - 1, :, :]
    oa[:oy, :, :] = top_row[np.newaxis, :, :]
    oa[oy + nh:, :, :] = bot_row[np.newaxis, :, :]
    return Image.fromarray(oa)


def edge_extend_h(out, ox, nw, tw):
    """Wide/ultrawide: extend art left/right edge column per row (continues
    horizontal lines like the bubble border and floorline)."""
    oa = np.asarray(out).copy()
    left_col = oa[:, ox, :]
    right_col = oa[:, ox + nw - 1, :]
    oa[:, :ox, :] = left_col[:, np.newaxis, :]
    oa[:, ox + nw:, :] = right_col[:, np.newaxis, :]
    return Image.fromarray(oa)


# --- tall ---
fn = M / "master_tall_384x768.png"
tw, th = 384, 768
ox, oy, nw, nh = fit_box(tw, th)
out = edge_extend_v(Image.open(fn).convert("RGB"), oy, nh, th)
out.save(fn)
print("fixed", fn.name)

# --- wide + ultrawide ---
for fn, (tw, th) in [("master_wide_768x384.png", (768, 384)),
                     ("master_ultrawide_832x256.png", (832, 256))]:
    p = M / fn
    ox, oy, nw, nh = fit_box(tw, th)
    out = edge_extend_h(Image.open(p).convert("RGB"), ox, nw, tw)
    out.save(p)
    print("fixed", fn)
