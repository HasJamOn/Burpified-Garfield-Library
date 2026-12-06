"""Rebuild tall extension as wall-above + table-below (local-only). Run: python -I fix_tall.py"""
import numpy as np
from PIL import Image, ImageFilter

SRC = Image.open("last_panel.png").convert("RGB").crop((2, 2, 367, 315))
mp = "ai_panel/masters/master_tall_384x768.png"
tw, th = 384, 768
rw, rh = SRC.size
s = min(tw / rw, th / rh)
nw, nh = round(rw * s), round(rh * s)
ox, oy = (tw - nw) // 2, (th - nh) // 2
fitted = np.asarray(SRC.resize((nw, nh), Image.LANCZOS)).astype(float)

out = Image.open(mp).convert("RGB")
oa = np.asarray(out).astype(float)
oa[oy:oy + nh, ox:ox + nw] = fitted

# wall band color: sample source rows above garfield head (~y 20-60 of src)
wall = np.asarray(SRC.crop((50, 20, 300, 60))).reshape(-1, 3).astype(float)
wall_mean, wall_std = wall.mean(axis=0), wall.std(axis=0) + 1
# table band color: sample source bottom rows
table = np.asarray(SRC.crop((50, rh - 30, 300, rh - 5))).reshape(-1, 3).astype(float)
table_mean, table_std = table.mean(axis=0), table.std(axis=0) + 1

rng = np.random.default_rng(7)


def grain(h, w, mean, std):
    g = rng.normal(0, 1, (h, w, 1)) * (std / 3)
    dots = ((np.arange(h)[:, None] % 3 == 0) & (np.arange(w)[None, :] % 3 == 0))[..., None] * -8
    return np.clip(mean + g + dots, 0, 255)


top_h = oy
bot_h = th - oy - nh
top = grain(top_h, tw, wall_mean, wall_std)
bot = grain(bot_h, tw, table_mean, table_std)
oa[0:oy, :] = top
oa[oy + nh:, :] = bot

fixed = Image.fromarray(np.clip(oa, 0, 255).astype(np.uint8))
band = fixed.filter(ImageFilter.GaussianBlur(2))
px, bp = fixed.load(), band.load()
B = 6
for y in range(oy - B, oy + B):
    for x in range(ox, ox + nw):
        px[x, y] = bp[x, y]
for y in range(oy + nh - B, oy + nh + B):
    for x in range(ox, ox + nw):
        px[x, y] = bp[x, y]
feather = Image.new("L", (nw, nh), 255).filter(ImageFilter.GaussianBlur(1))
fixed.paste(SRC.resize((nw, nh), Image.LANCZOS), (ox, oy), feather)
fixed.save(mp)
print(f"fixed tall box=({ox},{oy} {nw}x{nh}) wall={wall_mean.round(1)} table={table_mean.round(1)}", flush=True)
