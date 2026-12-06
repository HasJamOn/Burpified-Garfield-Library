"""True pre-patch vs post-patch comparison across the whole archive."""
import sys, os
from pathlib import Path
# repo root (scripts/legacy/ -> up two levels), so this runs from anywhere
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from PIL import Image
import recreate_garfield_archive as R

def old_gutter_box(strip):
    """Pre-patch detect_last_panel_bbox: strict gutters, no sanity pass."""
    gray = strip.convert("L")
    w, h = gray.size
    row_guts = R.find_white_gutters(gray, "y")
    interior_rows = [(s,e) for (s,e) in row_guts if s > int(0.08*h) and e < int(0.92*h)]
    if interior_rows:
        row_top = interior_rows[-1][1] + 1
        nrows = len(interior_rows) + 1
    else:
        row_top, nrows = 0, 1
    last = gray.crop((0, row_top, w, h))
    col_guts = R.find_white_gutters(last, "x")
    cw = w
    cl, cr = 0, w - 1
    interior = [(s,e) for (s,e) in col_guts if s > int(0.08*cw) and e < int(0.92*cw) and (e-s+1) >= 2]
    if interior:
        pl = interior[-1][1] + 1
    else:
        pl = cl + (2*(cr-cl))//3
    # approximate top/bottom from the strict-gutter path like the original did
    return pl, nrows

def old_box(strip):
    b = R.detect_last_panel_box_borders(strip)
    if b is not None: return b
    # fallback: original gutter path but WITHOUT the sanity pass.
    # Emulate by disabling: patch flag on module? simplest: replicate.
    gray = strip.convert("L"); w, h = gray.size
    row_guts = R.find_white_gutters(gray, "y")
    ir = [(s,e) for (s,e) in row_guts if s > int(0.08*h) and e < int(0.92*h)]
    row_top = ir[-1][1]+1 if ir else 0
    last = gray.crop((0, row_top, w, h))
    cg = R.find_white_gutters(last, "x")
    interior = [(s,e) for (s,e) in cg if s > int(0.08*w) and e < int(0.92*w) and (e-s+1) >= 2]
    pl = interior[-1][1]+1 if interior else (2*w)//3
    # vertical extent: original used row_top..bottom with margins like bbox fn;
    # approximate with content bounds used by detect_last_panel_bbox pre-patch:
    return (pl, row_top, w-2, h-2)

def iter_raw():
    root = os.path.join("archive", "_raw")
    for y in sorted(os.listdir(root)):
        yd = os.path.join(root, y)
        if not os.path.isdir(yd): continue
        for m in sorted(os.listdir(yd)):
            md = os.path.join(yd, m)
            if not os.path.isdir(md): continue
            for f in sorted(os.listdir(md)):
                yield os.path.splitext(f)[0], os.path.join(md, f)

changed = []
for date, p in iter_raw():
    try:
        strip = Image.open(p).convert("RGB")
        ob = old_box(strip)
        nb = R.MANUAL_LAST_PANEL_BOXES.get(date)
        if nb is None:
            nb = R.detect_last_panel_box_borders(strip)
            if nb is not None:
                bl,bt,br,bb = nb; bw = br-bl
                if bb-bt > 0.70*strip.height and not (0.18*strip.width <= bw <= 0.50*strip.width):
                    nb = None
            if nb is None:
                nb = R.detect_last_panel_bbox(strip)
        if ob[0] != nb[0]:  # left edge differs => panel placement changes
            changed.append((date, ob, nb))
    except Exception as e:
        print("ERR", date, e)

print("total changed (left edge differs):", len(changed))
import collections
print("by year:", dict(sorted(collections.Counter(d[:4] for d,_,_ in changed).items())))
with open("rescan_changed.txt","w") as fh:
    for d, ob, nb in changed:
        fh.write(f"{d}\t{ob}\t{nb}\n")
for d, ob, nb in changed[:10]: print(d, ob, nb)
