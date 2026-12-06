"""Shave source frame + per-side tone-match (local-only). Run: python -I fix_masters3.py"""
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

SRC = Image.open("last_panel.png").convert("RGB").crop((2, 2, 367, 315))  # drop 1px frame+scan edge
M = Path("ai_panel/masters")


def fit_box(tw, th):
    rw, rh = SRC.size
    s = min(tw / rw, th / rh)
    nw, nh = max(1, round(rw * s)), max(1, round(rh * s))
    return (tw - nw) // 2, (th - nh) // 2, nw, nh


def clean_ref(px):
    m = px.reshape(-1, 3).max(axis=1) > 25
    return px.reshape(-1, 3)[m] if m.sum() > 50 else px.reshape(-1, 3)


def tone_match(ext, ref):
    out = np.empty_like(ext)
    for c in range(3):
        e, r = ext[..., c].ravel(), ref[:, c]
        q = np.quantile(r, np.linspace(0, 1, 256))
        e_q = np.quantile(e, np.linspace(0, 1, 256))
        out[..., c] = np.interp(e, e_q, q).reshape(ext.shape[:2])
    return out


for mp in sorted(M.glob("master_*.png")):
    dims = mp.stem.split("_")[-1]
    tw, th = int(dims.split("x")[0]), int(dims.split("x")[1])
    rw, rh = SRC.size
    if mp.stem.startswith("master_square"):
        s = min(tw / rw, th / rh)
        nw, nh = round(rw * s), round(rh * s)
        ox, oy = (tw - nw) // 2, (th - nh) // 2
        out = Image.open(mp).convert("RGB")
        oa = np.asarray(out).astype(float)
        fitted = np.asarray(SRC.resize((nw, nh), Image.LANCZOS)).astype(float)
        oa[oy:oy + nh, ox:ox + nw] = fitted  # swap center to shaved fit
        oa[0:oy, ox:ox + nw] = np.repeat(fitted[0:1], oy, axis=0)
        oa[oy + nh:, ox:ox + nw] = np.repeat(fitted[-1:], th - oy - nh, axis=0)
        fixed = Image.fromarray(np.clip(oa, 0, 255).astype(np.uint8))
    else:
        ox, oy, nw, nh = fit_box(tw, th)
        fitted = np.asarray(SRC.resize((nw, nh), Image.LANCZOS)).astype(float)
        out = Image.open(mp).convert("RGB")
        oa = np.asarray(out).astype(float)
        oa[oy:oy + nh, ox:ox + nw] = fitted
        if ox > 0:
            oa[oy:oy + nh, 0:ox] = tone_match(oa[oy:oy + nh, 0:ox], clean_ref(fitted[:, 0:10]))
            oa[oy:oy + nh, ox + nw:tw] = tone_match(oa[oy:oy + nh, ox + nw:tw], clean_ref(fitted[:, -10:]))
        if oy > 0:
            oa[0:oy, ox:ox + nw] = tone_match(oa[0:oy, ox:ox + nw], clean_ref(fitted[0:10, :]))
            oa[oy + nh:th, ox:ox + nw] = tone_match(oa[oy + nh:th, ox:ox + nw], clean_ref(fitted[-10:, :]))
        fixed = Image.fromarray(np.clip(oa, 0, 255).astype(np.uint8))
        band = fixed.filter(ImageFilter.GaussianBlur(2))
        px, bp = fixed.load(), band.load()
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
    feather = Image.new("L", (nw, nh), 255).filter(ImageFilter.GaussianBlur(1))
    fixed.paste(SRC.resize((nw, nh), Image.LANCZOS), (ox, oy), feather)
    fixed.save(mp)
    print(f"fixed {mp.name} box=({ox},{oy} {nw}x{nh})", flush=True)
