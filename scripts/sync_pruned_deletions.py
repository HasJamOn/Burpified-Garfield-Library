"""Delete the art of community-pruned strips from the repo.

The Worker's D1 database is the source of truth for which strips are pruned.
This script takes those dates and removes each strip's PNG from
archive/YYYY/strips/, plus any month page left with no strips at all, so
GitHub Pages stops serving them (a pruned strip's direct link becomes a 404).
The caller then regenerates the archive pages and commits.

Usage:
  python scripts/sync_pruned_deletions.py --dates-json pruned.json
      pruned.json = wrangler's `d1 execute --json` output, or a plain list
      of "YYYY-MM-DD" strings.
Prints one line per deleted file and a summary; exits 0 even when there is
nothing to delete (writes the count to $GITHUB_OUTPUT as `deleted=N`).
"""
from __future__ import annotations

import argparse
import json
import os
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ARCHIVE = ROOT / "archive"
DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")


def parse_dates(raw: object) -> list[str]:
    """Accept wrangler JSON ([{results:[{strip_date:..}]}]) or a list of dates."""
    rows: list = []
    if isinstance(raw, list) and raw and isinstance(raw[0], dict) and "results" in raw[0]:
        for block in raw:
            rows.extend(r.get("strip_date") for r in block.get("results", []))
    elif isinstance(raw, list):
        rows = raw
    return sorted({d for d in rows if isinstance(d, str) and DATE_RE.match(d)})


def delete_pruned(dates: list[str], archive: Path = ARCHIVE) -> tuple[list[Path], list[Path]]:
    deleted, pages = [], []
    touched_months = set()
    for d in dates:
        y, m, _ = d.split("-")
        png = archive / y / "strips" / f"{d}.png"
        if png.exists():
            png.unlink()
            deleted.append(png)
            touched_months.add((y, m))
    # A month whose every strip is gone gets no page from the generator, so
    # its old page (pointing at deleted images) must go too.
    for y, m in sorted(touched_months):
        sdir = archive / y / "strips"
        if not any(sdir.glob(f"{y}-{m}-*.png")):
            page = archive / y / f"{y}-{m}.html"
            if page.exists():
                page.unlink()
                pages.append(page)
    return deleted, pages


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dates-json", required=True, type=Path)
    args = ap.parse_args()
    dates = parse_dates(json.loads(args.dates_json.read_text(encoding="utf-8")))
    deleted, pages = delete_pruned(dates)
    for p in deleted + pages:
        print("deleted", p.relative_to(ROOT))
    print(f"{len(dates)} pruned in D1; {len(deleted)} image(s) and {len(pages)} empty month page(s) removed now")
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a", encoding="utf-8") as f:
            f.write(f"deleted={len(deleted) + len(pages)}\n")


if __name__ == "__main__":
    main()
