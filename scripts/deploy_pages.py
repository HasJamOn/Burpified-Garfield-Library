#!/usr/bin/env python3
"""Deploy the site to Cloudflare Pages from a CLEAN git-tree export.

Why not `wrangler pages deploy .`: the repo working tree on this machine holds
~70k files, including gitignored local-only material that must never ship --
archive/_raw (original copyrighted strips), ai_panel/ (diffusion masters),
qa_archive/ (QA scratch). Deploying the dirty tree risks uploading originals
and blowing the Pages 20,000-file ceiling. This script deploys exactly what
git tracks:

  1. require a clean tree for tracked files (the whole site is generated and
     committed; CI's drift guard enforces this),
  2. export `git archive HEAD` into deploy_export/ (gitignored),
  3. guard: refuse if any local-only dir appears in the export, and enforce
     the file-count ceiling (warn > 19,500, fail > 20,000, mirroring CI),
  4. run `npx wrangler pages deploy deploy_export --project-name burpified-archive`.

Usage:
  python scripts/deploy_pages.py --dry-run   # build export + run guards only
  python scripts/deploy_pages.py             # build, guard, deploy
  Any extra arguments are passed through to wrangler (e.g. --branch preview).
"""
import io
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
EXPORT = REPO / "deploy_export"
PROJECT = "burpified-archive"

# Directories that must NEVER appear in a Pages deploy (local-only material:
# copyrighted originals, diffusion masters, QA scratch, secrets, caches).
FORBIDDEN_DIRS = {
    "_raw", "ai_panel", "qa_archive", "__pycache__", ".wrangler",
    "node_modules", ".ollama", "AppData", "Microsoft", "Ollama", "Google",
    "chk", ".git",
}
WARN_FILES, FAIL_FILES = 19_500, 20_000


def git_text(*args: str) -> str:
    out = subprocess.run(
        ["git", *args], cwd=REPO, capture_output=True, text=True, check=True
    )
    return out.stdout


def build_export() -> None:
    """Extract the committed tree (HEAD) into EXPORT/, nothing else."""
    if EXPORT.exists():
        shutil.rmtree(EXPORT)
    EXPORT.mkdir(parents=True)
    tar_bytes = subprocess.run(
        ["git", "archive", "--format=tar", "HEAD"],
        cwd=REPO, capture_output=True, check=True,
    ).stdout
    with tarfile.open(fileobj=io.BytesIO(tar_bytes)) as tf:
        try:
            tf.extractall(EXPORT, filter="data")
        except TypeError:  # Python < 3.12 has no filter kwarg
            tf.extractall(EXPORT)


def guard_export() -> bool:
    """Refuse deploys containing local-only material or over the ceiling."""
    ok = True
    bad = sorted(
        str(d.relative_to(EXPORT))
        for d in EXPORT.rglob("*")
        if d.is_dir() and FORBIDDEN_DIRS & set(d.relative_to(EXPORT).parts)
    )
    if bad:
        print("ERROR: forbidden directories in export (local-only material!):")
        for d in bad:
            print("  " + d)
        ok = False
    n_files = sum(1 for p in EXPORT.rglob("*") if p.is_file())
    print(f"Export: {n_files:,} files at {EXPORT}")
    if n_files > FAIL_FILES:
        print(f"ERROR: {n_files:,} files exceeds the Cloudflare Pages "
              f"{FAIL_FILES:,}-file deployment ceiling.")
        ok = False
    elif n_files > WARN_FILES:
        print(f"WARNING: {n_files:,} files is within {FAIL_FILES - n_files:,} "
              f"of the {FAIL_FILES:,}-file ceiling.")
    return ok


def main(argv: list[str]) -> int:
    dry_run = "--dry-run" in argv
    extra = [a for a in argv if a != "--dry-run"]

    # 1. Clean-tree requirement: a HEAD export silently omits uncommitted
    #    changes to tracked files, so refuse unless the tree is clean.
    dirty = git_text("status", "--porcelain", "--untracked-files=no").strip()
    if dirty:
        print("ERROR: tracked files have uncommitted changes:\n" + dirty)
        print("Commit (or stash) first -- the deploy exports the committed tree.")
        return 1
    head = git_text("rev-parse", "--short", "HEAD").strip()
    print(f"Deploying committed tree {head} (clean).")

    # 2-3. Export + guards.
    build_export()
    if not guard_export():
        print("Deploy aborted by guards; nothing was uploaded.")
        return 1

    # 4. Upload.
    if dry_run:
        print("--dry-run: export built and guards passed; no upload performed.")
        return 0
    npx = shutil.which("npx")
    if not npx:
        print("ERROR: npx not found on PATH (install Node.js / wrangler).")
        return 1
    cmd = [npx, "wrangler", "pages", "deploy", str(EXPORT),
           "--project-name", PROJECT, *extra]
    print("Running: " + " ".join(cmd))
    return subprocess.run(cmd, cwd=REPO).returncode


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
