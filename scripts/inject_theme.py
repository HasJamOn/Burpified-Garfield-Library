#!/usr/bin/env python3
"""Inject the shared light/dark theme into every archive HTML page.

Idempotent: pages that already reference assets/js/theme.js are skipped.
For each page it adds, right after <head>:
  * an inline no-flash script that applies the stored (or OS-preferred)
    theme before first paint, and
right before </head>:
  * <link rel="stylesheet" href=".../assets/css/theme.css">  (after the
    page's own <style> block, so the dark overrides win by source order)
right before </body>:
  * <script src=".../assets/js/theme.js" defer></script>

Asset paths are relative to each page's depth (archive/ -> ../assets/,
archive/YYYY/ -> ../../assets/, repo root -> assets/), matching how the
month pages already reach assets/js/voting-client.js.

Usage:  python scripts/inject_theme.py [repo_root]
Also invoked automatically by recreate_garfield_archive.py's index rebuild.
"""
import re
import sys
from pathlib import Path

FOUC_SCRIPT = (
    '<script>try{var _t=localStorage.getItem("burpTheme");'
    'if(_t==="dark"||(_t===null&&(localStorage.getItem("burpDark.v1")==="1"'
    '||(window.matchMedia&&matchMedia("(prefers-color-scheme: dark)").matches))))'
    'document.documentElement.classList.add("dark");}catch(e){}</script>'
)


def inject_file(path: Path, root: Path) -> bool:
    src = path.read_text(encoding="utf-8")
    if "assets/js/theme.js" in src:
        return False
    depth = len(path.relative_to(root).parts) - 1  # files sit one dir under root/archive etc.
    prefix = "../" * depth
    head_m = re.search(r"<head[^>]*>", src, re.I)
    close_head = re.search(r"</head>", src, re.I)
    close_body = re.search(r"</body>", src, re.I)
    if not (head_m and close_head and close_body):
        print(f"  skip {path.name}: missing head/body tags")
        return False
    link = f'<link rel="stylesheet" href="{prefix}assets/css/theme.css">'
    script = f'<script src="{prefix}assets/js/theme.js" defer></script>'
    out = src[: head_m.end()] + "\n  " + FOUC_SCRIPT + src[head_m.end(): close_head.start()] \
        + "\n  " + link + "\n" + src[close_head.start(): close_body.start()] \
        + "\n  " + script + "\n" + src[close_body.start():]
    path.write_text(out, encoding="utf-8")
    return True


def inject_all(root: Path) -> int:
    n = 0
    for path in sorted((root / "archive").rglob("*.html")):
        if inject_file(path, root):
            n += 1
    root_copy = root / "copyright.html"
    if root_copy.exists() and inject_file(root_copy, root):
        n += 1
    return n


if __name__ == "__main__":
    root = Path(sys.argv[1] if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent)
    count = inject_all(root)
    print(f"theme injected into {count} page(s)")
