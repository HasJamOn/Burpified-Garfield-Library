#!/usr/bin/env python3
"""
Recreate a Petr Zika-style Garfield comics archive (year/month HTML pages)
with the last panel of every strip replaced by the burp punchline panel image.

Usage:
  Process a local directory of comic strips (e.g. YYYY-MM-DD.png/gif/jpg):
       python3 recreate_garfield_archive.py --input-dir ./strips --panel image_274008.png --output-dir ./archive

  Originals are never downloaded: supply source strips locally via --input-dir.

Module layout (2026-12-08 split): the image pipeline lives in panel_fit.py,
the HTML templates in pagegen.py, and the shared site chrome in
site_chrome.py. This file is the CLI/orchestrator only. Legacy scripts under
scripts/legacy/ do `import recreate_garfield_archive as R`; the re-exports
below keep those import paths working.
"""

from __future__ import annotations

import argparse
from collections import defaultdict
from pathlib import Path

from PIL import Image

# Re-exports for scripts/legacy/* (`import recreate_garfield_archive as R`).
# New code should import panel_fit / pagegen / site_chrome directly.
from panel_fit import (DATE_RE, IMAGE_EXTS, MANUAL_LAST_PANEL_BOXES,
                       detect_last_panel_bbox, detect_last_panel_box_borders,
                       extract_date, fit_master_to_box, find_white_gutters,
                       iter_strip_files, load_masters, png_dimensions,
                       process_strips, replace_last_panel)
from pagegen import (build_archive_html, build_copyright_page,
                     rebuild_entries_from_output)


def main() -> None:
    parser = argparse.ArgumentParser(description="Recreate Petr Zika-style Garfield archive with replaced last panels.")
    parser.add_argument("--panel", type=Path, help="Path to replacement last panel image (not needed with --rebuild-index).")
    parser.add_argument("--input-dir", type=Path, help="Local directory containing comic strip images.")
    parser.add_argument("--output-dir", required=True, type=Path, help="Output directory for modified strips & HTML archive.")
    parser.add_argument("--rebuild-index", action="store_true",
                        help="Rebuild index/month HTML from already-processed strips without reprocessing images.")
    parser.add_argument("--masters-dir", type=Path, default=None,
                        help="Directory of outpainted master panels (master_*.png). When given, the "
                             "nearest-aspect master is fitted (crop + downscale only) instead of stretching.")
    parser.add_argument("--reprocess", action="store_true",
                        help="Rebuild every strip from _raw sources (used with --input-dir pointing at _raw "
                             "or after a panel/master change), overwriting existing outputs.")
    args = parser.parse_args()

    if not args.rebuild_index and not args.panel:
        parser.error("--panel is required unless --rebuild-index is given")

    if args.rebuild_index:
        entries_rb: dict[tuple[int, int], list[tuple[int, str]]] = defaultdict(list)
        for img in sorted((args.output_dir).glob("[0-9][0-9][0-9][0-9]/strips/*.png")):
            y, m = int(img.parent.parent.name), None
            mm = DATE_RE.search(img.stem)
            if mm:
                y, m, d = int(mm.group(1)), int(mm.group(2)), int(mm.group(3))
            else:
                continue
            entries_rb[(y, m)].append((d, f"strips/{img.name}"))
        entries_rb = rebuild_entries_from_output(args.output_dir)  # also re-injects the shared theme (+ R2 manifest strips)
        print(f"Rebuilt index for {sum(len(v) for v in entries_rb.values())} strip(s).")
        return

    panel_img = Image.open(args.panel).convert("RGBA")
    masters = load_masters(args.masters_dir)
    if args.masters_dir and not masters:
        print(f"Warning: --masters-dir {args.masters_dir} has no master_*.png; falling back to stretch.")
    elif masters:
        print(f"Loaded {len(masters)} master(s) from {args.masters_dir}.")
    source_files: list[Path] = []

    if args.input_dir:
        source_files.extend(iter_strip_files(args.input_dir))

    if not source_files:
        raise SystemExit("No input strips found. Provide --input-dir with your local source strips.")

    n_new = process_strips(source_files, panel_img, args.output_dir, masters, args.reprocess)
    rebuild_entries_from_output(args.output_dir)
    print(f"Processed {n_new} new strip(s) into {args.output_dir}")


if __name__ == "__main__":
    main()