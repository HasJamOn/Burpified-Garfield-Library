import sys, os
from pathlib import Path
# repo root (scripts/legacy/ -> up two levels), so this runs from anywhere
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from PIL import Image
import recreate_garfield_archive as R

masters = R.load_masters(Path("ai_panel/masters"))
panel = Image.open("last_panel.png")

dates = [l.split("\t")[0] for l in open("rescan_changed.txt") if l.strip()]
print("dates to reprocess:", len(dates), flush=True)

def raw_path(date):
    y, m, d = date.split("-")
    for ext in ("jpg","png","webp","gif","jpeg","bmp"):
        p = Path("archive/_raw")/y/m/f"{date}.{ext}"
        if p.exists(): return p
    return None

n, miss = 0, []
for i, date in enumerate(dates, 1):
    src = raw_path(date)
    if src is None:
        miss.append(date); continue
    y = date[:4]
    out = Path("archive")/y/"strips"/f"{date}.png"
    R.replace_last_panel(src, panel, out, masters)
    n += 1
    if i % 40 == 0: print(f"  {i}/{len(dates)}", flush=True)
print("reprocessed:", n, "missing raw:", miss)
