#!/usr/bin/env python3
"""One-shot repo patch: add the footer Vote Breakdown Bar slot + its script
tags to every committed HTML page (month pages, index, burp, static pages).
Idempotent: pages that already carry the slot are left untouched.

The bar itself is rendered client-side by assets/js/vote-breakdown.js; the
generator templates (recreate_garfield_archive.py, build_burp_page.py) emit
the same markup, so regenerated pages match the patched ones byte-for-byte.
"""
import re, pathlib, sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
DIV = '    <div id="vote-breakdown" class="vote-breakdown" data-vote-breakdown></div>'
SKIP = {"qa_archive"}

def patch(p: pathlib.Path) -> str:
    s = p.read_text(encoding="utf-8")
    if "</footer>" not in s:
        return "no-footer"           # redirect stubs (root index/copyright)
    changed = False
    if 'id="vote-breakdown"' not in s:
        s, n = re.subn(r"(?m)^  </footer>", DIV + "\n  </footer>", s, count=1)
        assert n == 1
        changed = True
    m = re.search(r'src="([^"]*assets/js/)theme.js"', s)
    if not m:
        return "partial"             # no theme tag: unexpected page shape
    pre = m.group(1)
    theme_line = re.search(r'(?m)^.*<script src="[^"]*assets/js/theme.js" defer></script>.*$', s).group(0)
    vc = re.search(r'(?m)^.*<script src="[^"]+voting-client.js" defer></script>.*$', s)
    if vc:
        if "vote-breakdown.js" not in s:
            line = vc.group(0)
            ind = line[: len(line) - len(line.lstrip())]
            s = s.replace(line, line + "\n" + ind + '<script src="%svote-breakdown.js" defer></script>' % pre, 1)
            changed = True
    else:
        # static pages (privacy / behind-the-burps / copyright) previously
        # skipped the sync client; the bar needs BurpSync.api, so they now
        # load voting-client.js too (boot is inert there: no widgets, no
        # month fetch, and any queued votes get flushed from any page).
        line = theme_line
        ind = line[: len(line) - len(line.lstrip())]
        s = s.replace(line, line + "\n" + ind + '<script src="%svoting-client.js" defer></script>' % pre
                      + "\n" + ind + '<script src="%svote-breakdown.js" defer></script>' % pre, 1)
        changed = True
    if changed:
        p.write_text(s, encoding="utf-8")
    return "patched" if changed else "already"

def main():
    counts = {}
    for p in sorted(ROOT.rglob("*.html")):
        if any(part in SKIP for part in p.parts):
            continue
        r = patch(p)
        counts[r] = counts.get(r, 0) + 1
    print(counts)

if __name__ == "__main__":
    sys.exit(main())
