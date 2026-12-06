"""Reprocess strips whose last-panel box was wrong under the old gutter detector."""
import sys, time
from pathlib import Path
from PIL import Image
# repo root (scripts/legacy/ -> up two levels), so this runs from anywhere
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
import recreate_garfield_archive as R

lines = [l.strip() for l in open('qa_archive/round5_refit/fit_proposal/reprocess_flagged.txt') if l.strip()]
pairs = [(Path(l.split('|')[0]), Path(l.split('|')[1])) for l in lines]
masters = R.load_masters(Path('ai_panel/masters'))
panel = Image.open('last_panel.png')
print('masters:', len(masters), 'pairs:', len(pairs), flush=True)
t0 = time.time()
for i, (src, out) in enumerate(pairs, 1):
    R.replace_last_panel(src, panel, out, masters)
    if i % 500 == 0:
        print(f'{i}/{len(pairs)} done, {time.time()-t0:.0f}s', flush=True)
print(f'DONE {len(pairs)} strips in {time.time()-t0:.0f}s', flush=True)
