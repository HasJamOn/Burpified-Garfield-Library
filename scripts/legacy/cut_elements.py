"""Perfect element cutouts from last_panel.png (8x BURP, 369x317).

Method: background = near-white connected to seed points -> transparent;
everything else (ink + fur + skin + shirt + enclosed whites like teeth,
eyes, mug) is kept. No region-growing, so nothing can leak.
Color exclusions keep Jon/Garfield disjoint where boxes overlap.

- bubble  : rows 1..77 dark + traced tail-wedge darks (overlaps ears/hair by design)
- garfield: box (28,78,200,296), excludes SKIN|PINK
- jon     : WHOLE Jon box (175,94,366,289), excludes ORANGE|YELLOW
- signature: rows 288..293 runs 2..24px; floorline: rows 287..293 runs >=30px
- tail    : dark inside traced wedge (for flexible re-layout)
Run: python -I cut_elements.py
"""
from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

SRC = Path("last_panel.png")
OUT = Path("elements")
OUT.mkdir(exist_ok=True)

FULL = Image.open(SRC).convert("RGB")
A = np.asarray(FULL).astype(np.int32)
DARK = A.max(axis=2) < 120
WHITE = A.sum(axis=2) > 700
H, W = DARK.shape
R, G, B = A[..., 0], A[..., 1], A[..., 2]

ORANGE = (R > 150) & (G > 90) & (G < 190) & (B < 160)
YELLOW = (R > 200) & (G > 190) & (B < 180)
PINK = (R > 170) & (G < 170) & (B > 100) & (B < 200)
SKIN = (R > 200) & (G > 170) & (B > 120) & (B < 220) & ~YELLOW


def bg_from_seeds(box, seeds):
    """White-connected-to-seeds mask inside box."""
    x0, y0, x1, y1 = box
    wht = WHITE[y0:y1, x0:x1]
    h, w = wht.shape
    seen = np.zeros((h, w), bool)
    dq = deque()
    for sx, sy in seeds:
        lx, ly = sx - x0, sy - y0
        if 0 <= lx < w and 0 <= ly < h and wht[ly, lx] and not seen[ly, lx]:
            seen[ly, lx] = True
            dq.append((ly, lx))
    while dq:
        y, x = dq.popleft()
        for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
            ny, nx = y + dy, x + dx
            if 0 <= ny < h and 0 <= nx < w and wht[ny, nx] and not seen[ny, nx]:
                seen[ny, nx] = True
                dq.append((ny, nx))
    return seen


def border_seeds(box):
    x0, y0, x1, y1 = box
    s = []
    for x in range(x0, x1, 2):
        s += [(x, y0), (x, y1 - 1)]
    for y in range(y0, y1, 2):
        s += [(x0, y), (x1 - 1, y)]
    return s


def save(name, box, fg):
    x0, y0, x1, y1 = box
    m = Image.fromarray(np.where(fg, 255, 0).astype(np.uint8), "L")
    m = m.filter(ImageFilter.GaussianBlur(0.6))
    rgba = FULL.convert("RGBA").crop(box)
    rgba.putalpha(m)
    rgba.save(OUT / f"{name}.png")
    op = (np.asarray(m) > 128).mean() * 100
    print(f"{name} {(x1-x0, y1-y0)} opaque {op:.1f}%", flush=True)


def trace_tail():
    pts = {}
    for y in range(75, 136):
        xs = np.where(DARK[y, 135:250])[0] + 135
        if not len(xs):
            continue
        runs = []
        s = p = xs[0]
        for x in xs[1:]:
            if x > p + 1:
                runs.append((s, p))
                s = x
            p = x
        runs.append((s, p))
        thin = [r for r in runs if r[1] - r[0] <= 5]
        if len(thin) >= 2:
            pts[y] = (thin[0][0], thin[-1][1])
        elif len(thin) == 1 and y < 125 and thin[0][0] < 200:
            pts[y] = (thin[0][0], thin[0][1])
    ys = sorted(pts)
    rows = {}
    for y in range(ys[0], 136):
        if y in pts:
            rows[y] = pts[y]
        else:
            py = max(rows)
            if y - py > 4:
                break
            rows[y] = rows[py]
    return rows


TAIL = trace_tail()
print(f"tail rows {min(TAIL)}..{max(TAIL)}", flush=True)

# --- bubble: rows 1..77 dark + tail wedge darks ---
bub = np.zeros((H, W), bool)
bub[1:78, 1:368] = DARK[1:78, 1:368]
for y, (L, Rr) in TAIL.items():
    lo, hi = max(1, L - 2), min(W - 1, Rr + 3)
    bub[y, lo:hi] = DARK[y, lo:hi]
save("bubble", (1, 1, 368, 135), bub[1:135, 1:368])

# --- garfield: keep everything not seed-connected white ---
GBOX = (28, 78, 200, 296)
gfg = ~bg_from_seeds(GBOX, border_seeds(GBOX))
gfg &= ~(SKIN[78:296, 28:200] | PINK[78:296, 28:200])
save("garfield", GBOX, gfg)

# --- jon WHOLE: face+shirt+hand+mug ---
JBOX = (175, 94, 366, 289)
jfg = ~bg_from_seeds(JBOX, border_seeds(JBOX))
jfg &= ~(ORANGE[94:289, 175:366] | YELLOW[94:289, 175:366])
save("jon", JBOX, jfg)

# --- signature: rows 288..293, runs 2..24px ---
sig = np.zeros((H, W), bool)
for y in range(288, 294):
    xs = np.where(DARK[y])[0]
    if not len(xs):
        continue
    runs = []
    s = p = xs[0]
    for x in xs[1:]:
        if x > p + 1:
            runs.append((s, p))
            s = x
        p = x
    runs.append((s, p))
    for s, e in runs:
        if 2 <= e - s <= 24:
            sig[y, s:e + 1] = True
ys, xs = np.where(sig)
save("signature", (int(xs.min()) - 2, 286, int(xs.max()) + 3, 296),
     sig[286:296, int(xs.min()) - 2:int(xs.max()) + 3])

# --- floorline: rows 287..293, runs >= 30px ---
fl = np.zeros((H, W), bool)
for y in range(287, 294):
    xs = np.where(DARK[y])[0]
    if not len(xs):
        continue
    runs = []
    s = p = xs[0]
    for x in xs[1:]:
        if x > p + 1:
            runs.append((s, p))
            s = x
        p = x
    runs.append((s, p))
    for s, e in runs:
        if e - s >= 30:
            fl[y, s:e + 1] = True
save("floorline", (0, 285, 369, 296), fl[285:296, 0:369])

# --- tail wedge ---
tail = np.zeros((H, W), bool)
for y, (L, Rr) in TAIL.items():
    lo, hi = max(1, L - 2), min(W - 1, Rr + 3)
    tail[y, lo:hi] = DARK[y, lo:hi]
ys, xs = np.where(tail)
save("tail", (int(xs.min()) - 2, min(TAIL), int(xs.max()) + 3, max(TAIL) + 1),
     tail[min(TAIL):max(TAIL) + 1, int(xs.min()) - 2:int(xs.max()) + 3])
