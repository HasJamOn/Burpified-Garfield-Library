#!/usr/bin/env python3
"""Seed the D1 `strips` table with every burpified strip in the archive.

Scans archive/<YYYY>/strips/*.png, assigns integer ids 1..N in date order
(matching worker/schema.sql), and writes chunked SQL files of 500
`INSERT OR IGNORE` rows each into worker/seed_chunks/. Then executes them
against the remote D1 database via wrangler (or just prints the commands
with --dry-run).

Usage:
  python scripts/seed_d1.py                # generate + execute --remote
  python scripts/seed_d1.py --dry-run      # generate SQL only
  python scripts/seed_d1.py --local        # execute against local D1
"""
import argparse
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ARCHIVE = ROOT / "archive"
CHUNK_DIR = ROOT / "worker" / "seed_chunks"
CHUNK_SIZE = 500
DB_NAME = "burp-votes"
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def collect_strip_dates() -> list[str]:
    dates = []
    for ydir in sorted(ARCHIVE.iterdir()):
        if not re.fullmatch(r"\d{4}", ydir.name):
            continue
        sdir = ydir / "strips"
        if not sdir.is_dir():
            continue
        for p in sorted(sdir.glob("*.png")):
            if DATE_RE.fullmatch(p.stem):
                dates.append(p.stem)
    dates.sort()
    return dates


def write_chunks(dates: list[str]) -> list[Path]:
    CHUNK_DIR.mkdir(parents=True, exist_ok=True)
    for old in CHUNK_DIR.glob("seed_*.sql"):
        old.unlink()
    paths = []
    n_chunks = (len(dates) + CHUNK_SIZE - 1) // CHUNK_SIZE
    for c in range(n_chunks):
        rows = dates[c * CHUNK_SIZE:(c + 1) * CHUNK_SIZE]
        lines = ["-- chunk %d of %d" % (c + 1, n_chunks)]
        for offset, d in enumerate(rows):
            strip_id = c * CHUNK_SIZE + offset + 1
            lines.append(
                "INSERT OR IGNORE INTO strips (id, strip_date) VALUES (%d, '%s');"
                % (strip_id, d)
            )
        p = CHUNK_DIR / ("seed_%03d.sql" % (c + 1))
        p.write_text("\n".join(lines) + "\n", encoding="utf-8")
        paths.append(p)
    return paths


def run_remote(chunk: Path, local: bool) -> bool:
    cmd = (["npx.cmd", "-y", "wrangler", "d1", "execute", DB_NAME]
           if sys.platform == "win32" else
           ["npx", "-y", "wrangler", "d1", "execute", DB_NAME])
    cmd.append("--local" if local else "--remote")
    cmd += ["--file", str(chunk), "--yes"]
    proc = subprocess.run(cmd, cwd=ROOT / "worker", capture_output=True, text=True)
    if proc.returncode != 0:
        print(proc.stdout)
        print(proc.stderr, file=sys.stderr)
        return False
    return True


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="generate SQL only")
    ap.add_argument("--local", action="store_true", help="execute against local D1")
    args = ap.parse_args()

    dates = collect_strip_dates()
    if len(dates) < 1000:
        print("guard: only %d strips found - refusing to seed" % len(dates), file=sys.stderr)
        return 1
    print("found %d strips (%s .. %s)" % (len(dates), dates[0], dates[-1]))

    paths = write_chunks(dates)
    print("wrote %d chunk files of <=%d rows to %s" % (len(paths), CHUNK_SIZE, CHUNK_DIR))

    if args.dry_run:
        print("dry-run: not executing")
        return 0

    ok = 0
    for p in paths:
        if run_remote(p, args.local):
            ok += 1
        else:
            print("FAILED: %s" % p.name, file=sys.stderr)
            return 1
    print("seeded %d/%d chunks into %s (%s)" % (ok, len(paths), DB_NAME, "local" if args.local else "remote"))

    # Keep wrangler.toml's TOTAL_STRIPS in sync with reality.
    toml_path = ROOT / "worker" / "wrangler.toml"
    text = toml_path.read_text(encoding="utf-8")
    new_text = re.sub(r'TOTAL_STRIPS = "\d+"', 'TOTAL_STRIPS = "%d"' % len(dates), text)
    if new_text != text:
        toml_path.write_text(new_text, encoding="utf-8")
        print('updated wrangler.toml TOTAL_STRIPS = "%d"' % len(dates))
    return 0


if __name__ == "__main__":
    sys.exit(main())
