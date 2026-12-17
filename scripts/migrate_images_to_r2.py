"""Move the strip art from this repo into a Cloudflare R2 bucket.

Run on your own machine, from the repo root, with the PNGs still checked out.
Nothing here touches git: deleting the PNGs and purging history are separate
steps (see README, "Moving the images to R2").

What it does, in order:
  1. manifest  writes archive/strips_manifest.json: every strip date and its
               pixel size. NO storage keys. This file is committed so the page
               generator keeps working once the PNGs leave the repo.
  2. upload    uploads each strip that is not already pruned to R2 under a
               random, unguessable key (S3-compatible API, parallel, resumable).
  3. sql       writes worker/.r2_image_keys/*.sql: one UPDATE per strip that
               records its key in strips.image_key (skips pruned strips).
  4. apply     runs those SQL files against D1 with wrangler.

The date -> key map is kept in worker/.r2_keys.json (gitignored). Treat it like
a secret: anyone holding it can fetch strips directly from the bucket. Delete
it once step 4 has succeeded; D1 is the source of truth after that.

Setup:
  pip install boto3 pillow
  npx wrangler r2 bucket create burp-strips
  # R2 > Manage API tokens > Create token (Object Read & Write, this bucket):
  export R2_ACCOUNT_ID=...  R2_ACCESS_KEY_ID=...  R2_SECRET_ACCESS_KEY=...

Usage:
  python scripts/migrate_images_to_r2.py --dry-run      # count + manifest only
  python scripts/migrate_images_to_r2.py                # manifest + upload + sql
  python scripts/migrate_images_to_r2.py --apply        # ...and write keys to D1
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import re
import secrets
import subprocess
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ARCHIVE = ROOT / "archive"
MANIFEST = ARCHIVE / "strips_manifest.json"
KEYS_FILE = ROOT / "worker" / ".r2_keys.json"
SQL_DIR = ROOT / "worker" / ".r2_image_keys"
DB_NAME = "burp-votes"
DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
SQL_CHUNK = 500  # statements per file (D1 execute limits)


def strip_files() -> dict[str, Path]:
    out = {}
    for p in sorted(ARCHIVE.glob("[0-9][0-9][0-9][0-9]/strips/*.png")):
        if DATE_RE.match(p.stem):
            out[p.stem] = p
    return out


def write_manifest(files: dict[str, Path]) -> None:
    from PIL import Image  # only needed for this step

    strips = {}
    for date, p in files.items():
        with Image.open(p) as im:
            strips[date] = [im.width, im.height]
    # Merge with an existing manifest so re-runs after a partial delete keep
    # dates whose PNG is already gone.
    if MANIFEST.exists():
        old = json.loads(MANIFEST.read_text(encoding="utf-8")).get("strips", {})
        old.update(strips)
        strips = old
    body = {
        "note": "Strip dates and pixel sizes for the page generator. No storage keys.",
        "strips": dict(sorted(strips.items())),
    }
    MANIFEST.write_text(json.dumps(body, indent=0, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"manifest: {len(strips)} strips -> {MANIFEST.relative_to(ROOT)}")


def wrangler_json(sql: str) -> list[dict]:
    cmd = ["npx", "--yes", "wrangler@4", "d1", "execute", DB_NAME, "--remote", "--json", "--command", sql]
    res = subprocess.run(cmd, cwd=ROOT / "worker", capture_output=True, text=True, check=True)
    data = json.loads(res.stdout)
    return data[0]["results"] if data else []


def pruned_dates() -> set[str]:
    rows = wrangler_json("SELECT strip_date FROM strips WHERE status = 'pruned'")
    return {r["strip_date"] for r in rows}


def load_keys() -> dict[str, dict]:
    if KEYS_FILE.exists():
        return json.loads(KEYS_FILE.read_text(encoding="utf-8"))
    return {}


def save_keys(keys: dict[str, dict]) -> None:
    KEYS_FILE.parent.mkdir(parents=True, exist_ok=True)
    tmp = KEYS_FILE.with_suffix(".tmp")
    tmp.write_text(json.dumps(keys, indent=0, sort_keys=True), encoding="utf-8")
    tmp.replace(KEYS_FILE)


def s3_client():
    import boto3  # only needed for this step

    acct = os.environ.get("R2_ACCOUNT_ID")
    kid = os.environ.get("R2_ACCESS_KEY_ID")
    sec = os.environ.get("R2_SECRET_ACCESS_KEY")
    if not (acct and kid and sec):
        sys.exit("set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY first")
    return boto3.client(
        "s3",
        endpoint_url=f"https://{acct}.r2.cloudflarestorage.com",
        aws_access_key_id=kid,
        aws_secret_access_key=sec,
        region_name="auto",
    )


def upload(files: dict[str, Path], skip: set[str], bucket: str, workers: int) -> dict[str, dict]:
    keys = load_keys()
    todo = [d for d in files if d not in skip and not keys.get(d, {}).get("uploaded")]
    print(f"upload: {len(todo)} to go ({len(keys)} already keyed, {len(skip)} pruned skipped)")
    client = s3_client()
    lock = threading.Lock()
    done = 0

    def one(date: str) -> None:
        nonlocal done
        with lock:
            entry = keys.setdefault(date, {"key": secrets.token_urlsafe(24) + ".png"})
        client.upload_file(
            str(files[date]), bucket, entry["key"],
            ExtraArgs={"ContentType": "image/png", "CacheControl": "public, max-age=86400"},
        )
        with lock:
            entry["uploaded"] = True
            done += 1
            if done % 250 == 0:
                save_keys(keys)
                print(f"  {done}/{len(todo)}")

    with cf.ThreadPoolExecutor(max_workers=workers) as pool:
        for fut in cf.as_completed([pool.submit(one, d) for d in todo]):
            fut.result()  # surface the first failure; progress is saved
    save_keys(keys)
    print(f"upload: done ({done} uploaded this run)")
    return keys


def write_sql(keys: dict[str, dict], skip: set[str]) -> list[Path]:
    SQL_DIR.mkdir(parents=True, exist_ok=True)
    for old in SQL_DIR.glob("*.sql"):
        old.unlink()
    rows = [(d, e["key"]) for d, e in sorted(keys.items()) if e.get("uploaded") and d not in skip]
    paths = []
    for i in range(0, len(rows), SQL_CHUNK):
        lines = [
            "UPDATE strips SET image_key = '%s' WHERE strip_date = '%s' AND status != 'pruned';" % (k, d)
            for d, k in rows[i:i + SQL_CHUNK]
            if re.fullmatch(r"[A-Za-z0-9_-]+\.png", k) and DATE_RE.match(d)
        ]
        p = SQL_DIR / ("keys_%03d.sql" % (i // SQL_CHUNK + 1))
        p.write_text("\n".join(lines) + "\n", encoding="utf-8")
        paths.append(p)
    print(f"sql: {len(rows)} updates in {len(paths)} file(s) under {SQL_DIR.relative_to(ROOT)}")
    return paths


def apply_sql(paths: list[Path], quiet: bool = False) -> None:
    # quiet: wrangler's output can echo statements (which hold storage keys);
    # in public CI logs only a pass/fail line per file is printed.
    for p in paths:
        res = subprocess.run(
            ["npx", "--yes", "wrangler@4", "d1", "execute", DB_NAME, "--remote", "--yes", "--file", str(p)],
            cwd=ROOT / "worker", capture_output=quiet, text=True,
        )
        if res.returncode != 0:
            sys.exit(f"applying {p.name} failed (exit {res.returncode})" + ("" if quiet else ""))
        print(f"applied {p.name}")


def purge_pruned(bucket: str) -> None:
    """Delete R2 objects of strips that were pruned after their upload and
    still hold an image_key (the Worker deletes on prune once STRIPS is bound;
    this sweeps anything from before that). Prints dates only."""
    rows = wrangler_json(
        "SELECT strip_date, image_key FROM strips WHERE status = 'pruned' AND image_key IS NOT NULL"
    )
    if not rows:
        print("purge: nothing to delete")
        return
    client = s3_client()
    for i in range(0, len(rows), 1000):
        chunk = rows[i:i + 1000]
        client.delete_objects(Bucket=bucket, Delete={"Objects": [{"Key": r["image_key"]} for r in chunk], "Quiet": True})
    dates = [r["strip_date"] for r in rows if DATE_RE.match(r["strip_date"])]
    for i in range(0, len(dates), 200):
        part = dates[i:i + 200]
        wrangler_json("UPDATE strips SET image_key = NULL WHERE status = 'pruned' AND strip_date IN (" +
                      ",".join("'%s'" % d for d in part) + ")")
    print(f"purge: deleted {len(rows)} pruned strip image(s)")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--bucket", default="burp-strips")
    ap.add_argument("--workers", type=int, default=16)
    ap.add_argument("--dry-run", action="store_true", help="manifest + counts only, no upload")
    ap.add_argument("--apply", action="store_true", help="also write the keys to D1 with wrangler")
    ap.add_argument("--quiet-keys", action="store_true",
                    help="never let wrangler output (which can echo keys) reach the log - for public CI")
    ap.add_argument("--purge-pruned", action="store_true",
                    help="only delete R2 objects of pruned strips that still hold a key, then exit")
    ap.add_argument("--no-pruned-check", action="store_true",
                    help="don't ask D1 for pruned strips (uploads them too; purge them afterwards)")
    args = ap.parse_args()

    if args.purge_pruned:
        purge_pruned(args.bucket)
        return

    files = strip_files()
    min_strips = int(os.environ.get("MIGRATE_MIN_STRIPS", "17000"))  # guard against a partial checkout
    if len(files) < min_strips and not args.dry_run:
        sys.exit(f"only {len(files)} PNGs found under archive/*/strips - run with the images checked out")
    write_manifest(files)
    skip = set() if args.no_pruned_check else pruned_dates()
    print(f"found {len(files)} strips; {len(skip)} already pruned (never uploaded)")
    if args.dry_run:
        return
    keys = upload(files, skip, args.bucket, args.workers)
    paths = write_sql(keys, skip)
    if args.apply:
        apply_sql(paths, quiet=args.quiet_keys)
        print("done. Next: set IMAGE_BASE + the STRIPS binding in worker/wrangler.toml and deploy.")
    else:
        print("review the SQL, then re-run with --apply (uploads are skipped on re-runs).")


if __name__ == "__main__":
    main()
