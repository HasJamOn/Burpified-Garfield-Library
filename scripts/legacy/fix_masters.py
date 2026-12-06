"""Re-apply tone/seam fixes to correct-panel masters (local-only, no uploads).

Same proven fixes as prior CLOCK-panel generation, re-tuned for 8-BURP panel:
1. square: replace near-black extension bands with edge-row extend fill
   (the 512x440 box leaves 36px bands top/bottom; diffusion left them black).
2. wide/ultrawide/tall: quantile histogram-match extensions to source edge
   columns + 12px GaussianBlur(2) band straddling each seam.
Run: python -I fix_masters.py
"""
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

SRC = Image.open("last_panel.png").convert("RGB")
M = Path("ai_panel/masters")
sa = np.asarray(SRC).astype(float)


def fit_box(tw, th):
    rw, rh = SRC.size
    s = min(tw / rw, th / rh)
    nw, nh = max(1, round(rw * s)), max(1, round(rh * s))
    return (tw - nw) // 2, (th - nh) // 2, nw, nh


def tone_match(ext, ref):
    """Quantile match each channel of ext to ref distribution."""
    out = np.empty_like(ext)
    for c in range(3):
        e, r = ext[..., c].ravel(), ref[..., c].ravel()
        q = np.quantile(r, np.linspace(0, 1, 256))
        e_q = np.quantile(e, np.linspace(0, 1, 256))
        lut = np.interp(e, e_q, q)
        out[..., c] = lut.reshape(ext.shape[:2])
    return out


for mp in sorted(M.glob("master_*.png")):
    dims = mp.stem.split("_")[-1]
    tw, th = int(dims.split("x")[0]), int(dims.split("x")[1])
    ox, oy, nw, nh = fit_box(tw, th)
    out = Image.open(mp).convert("RGB")
    oa = np.asarray(out).astype(float)
    fitted = np.asarray(SRC.resize((nw, nh), Image.LANCZOS)).astype(float)

    if mp.stem.startswith("master_square"):
        # top band: extend first fitted row upward; bottom: last row downward
        top, bot = fitted[0:1], fitted[-1:]
        oa[0:oy, ox:ox + nw] = np.repeat(top, oy, axis=0)
        oa[oy + nh:, ox:ox + nw] = np.repeat(bot, th - oy - nh, axis=0)
    else:
        # left/right or top/bottom extension regions -> tone-match to edge cols/rows
        if ox > 0:
            ref = fitted[:, 0:8].reshape(-1, 3)
            for sl in (slice(0, ox), slice(ox + nw, tw)):
                reg = oa[oy:oy + nh, sl]
                oa[oy:oy + nh, sl] = tone_match(reg, ref)
        if oy > 0:
            ref = fitted[0:8, :].reshape(-1, 3)
            for sl in (slice(0, oy), slice(oy + nh, th)):
                reg = oa[sl, ox:ox + nw]
                oa[sl, ox:ox + nw] = tone_match(reg, ref)

    fixed = Image.fromarray(np.clip(oa, 0, 255).astype(np.uint8))
    # 12px band blur straddling each seam
    px = fixed.load()
    band = fixed.filter(ImageFilter.GaussianBlur(2))
    bp = band.load()
    B = 6
    if ox > 0:
        for x in range(ox - B, ox + B):
            for y in range(oy, oy + nh):
                px[x, y] = bp[x, y]
        for x in range(ox + nw - B, ox + nw + B):
            for y in range(oy, oy + nh):
                px[x, y] = bp[x, y]
    if oy > 0:
        for y in range(oy - B, oy + B):
            for x in range(ox, ox + nw):
                px[x, y] = bp[x, y]
        for y in range(oy + nh - B, oy + nh + B):
            for x in range(ox, ox + nw):
                px[x, y] = bp[x, y]
    # re-paste exact center so blur never touches original pixels
    feather = Image.new("L", (nw, nh), 255).filter(ImageFilter.GaussianBlur(1))
    fixed.paste(SRC.resize((nw, nh), Image.LANCZOS), (ox, oy), feather)
    fixed.save(mp)
    print(f"fixed {mp.name}", flush=True)
