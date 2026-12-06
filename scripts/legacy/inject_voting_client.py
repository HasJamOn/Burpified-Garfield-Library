#!/usr/bin/env python3
"""SUPERSEDED (kept for reference): recreate_garfield_archive.py and
build_burp_page.py now natively emit the voting-sync snippet, and all
archive pages already contain it, so this script is a no-op on the current
repo. Do not rely on it for new pages.

Inject the shared voting-client.js + hidden honeypot into existing archive
pages (idempotent). Adds, before </body> of every month page and burp.html:

  <input type="text" id="burp-hp" name="website" ...>  (honeypot, hidden)
  <script src="../..[/assets]/js/voting-client.js" defer></script>

Pages already containing the marker "voting-client.js" are skipped, so this
is safe to re-run. Generator templates (recreate_garfield_archive.py and
build_burp_page.py) carry the same snippet for future rebuilds.

Usage:  python scripts/inject_voting_client.py [--dry-run]
"""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ARCHIVE = ROOT / "archive"
MARKER = "voting-client.js"

HONEYPOT = (
    '<input type="text" id="burp-hp" name="website" value="" tabindex="-1" '
    'autocomplete="off" aria-hidden="true" '
    'style="position:absolute;left:-9999px;width:1px;height:1px;opacity:0">'
)


def snippet(script_src: str) -> str:
    return (
        f"<!-- voting-sync -->\n{HONEYPOT}\n"
        f'<script src="{script_src}" defer></script>\n'
    )


def inject(path: Path, script_src: str, dry: bool) -> bool:
    text = path.read_text(encoding="utf-8")
    if MARKER in text:
        return False
    if "</body>" not in text:
        print(f"  !! {path.relative_to(ROOT)}: no </body>, skipped")
        return False
    new = text.replace("</body>", snippet(script_src) + "</body>", 1)
    if not dry:
        path.write_text(new, encoding="utf-8")
    return True


def main() -> None:
    dry = "--dry-run" in sys.argv
    n = 0
    # month pages: /archive/YYYY/YYYY-MM.html -> repo-root assets two levels up
    for page in sorted(ARCHIVE.glob("*/*.html")):
        if inject(page, "../../assets/js/voting-client.js", dry):
            n += 1
            print(f"  injected: {page.relative_to(ROOT)}")
    # burp.html sits directly in /archive
    burp = ARCHIVE / "burp.html"
    if burp.exists() and inject(burp, "../assets/js/voting-client.js", dry):
        n += 1
        print(f"  injected: archive/burp.html")
    print(f"{'would patch' if dry else 'patched'} {n} page(s)")


if __name__ == "__main__":
    main()
