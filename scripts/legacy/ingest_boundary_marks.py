"""Ingest qa_boundary/boundary_answers.json into boundary_overrides.json.

boundary_overrides.json is merged into MANUAL_LAST_PANEL_BOXES at import time
by recreate_garfield_archive.py, so every future processing run picks these up.

Format of boundary_answers.json: {date: {"ok"?: true, "box"?: [l,t,r,b], "note"?: str}}
  - box present (and != detector default) -> written to boundary_overrides.json
  - ok only                              -> recorded in boundary_ok_groundtruth.json
                                            (regression: detector must agree next time)
"""
from __future__ import annotations
import json, re, sys
from pathlib import Path

# repo root (this script lives in scripts/legacy/); qa_boundary/ and
# boundary_overrides.json are read/written at the repo root
ROOT = Path(__file__).resolve().parents[2]
ANSWERS = ROOT / "qa_boundary" / "boundary_answers.json"

def detected_boxes():
    """Pull the detected boxes recorded when the review page was built."""
    html = (ROOT / "qa_boundary" / "boundary_review.html").read_text(encoding="utf-8")
    items = json.loads(re.search(r"const ITEMS = (\[.*?\]);\n", html, re.S).group(1))
    return {it["date"]: it["box"] for it in items}

def main():
    answers = json.loads(ANSWERS.read_text(encoding="utf-8"))
    det = detected_boxes()
    overrides, ok_gt = {}, {}
    for date, e in sorted(answers.items()):
        if e.get("box") and det.get(date) and e["box"] != det[date]:
            overrides[date] = e["box"]
        if e.get("ok") and not e.get("box"):
            ok_gt[date] = det.get(date)
        if e.get("note"):
            overrides.setdefault(date + "##note", e["note"])  # notes kept for reference
    (ROOT / "boundary_overrides.json").write_text(json.dumps(overrides, indent=1), encoding="utf-8")
    (ROOT / "boundary_ok_groundtruth.json").write_text(json.dumps(ok_gt, indent=1), encoding="utf-8")
    print(f"overrides written: {len(overrides)}  ok-groundtruth: {len(ok_gt)}")
    for d in overrides: print("  ", d, overrides[d])

if __name__ == "__main__":
    main()
