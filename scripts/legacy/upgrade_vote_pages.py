#!/usr/bin/env python3
"""SUPERSEDED (kept for reference): recreate_garfield_archive.py's
BURP_MONTH_SCRIPT already carries the server-backed, defer-race-safe version
and every month page is upgraded, so this script is a no-op on the current
repo. Running it would also revert the generator's defer-race fix, which is
why it now lives in scripts/legacy/.

Upgrade the per-strip "Does it Burp?" inline script on every month page to the
server-backed version:

  * one vote per strip per browser (buttons lock after voting)
  * displayed tallies come from the shared backend (GET /month/:YYYY-MM) so the
    server is the source of truth; localStorage only records NEW votes for the
    sync queue
  * strips this browser already voted for (or that the server has seen from this
    anonymous id) are locked via POST /voted

Also rewrites the BURP_MONTH_SCRIPT constant in recreate_garfield_archive.py so
future regenerations produce the same script. Idempotent: pages whose inline
block is already the new version are skipped.

Usage:  python scripts/upgrade_vote_pages.py [--dry-run]
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ARCHIVE = ROOT / "archive"

NEW_BLOCK = """<script>
(function(){
var KEY="doesItBurp.v1", VKEY="doesItBurp.voted.v1", store={}, voted={}, server=null;
try{store=JSON.parse(localStorage.getItem(KEY))||{};}catch(e){store={};}
try{voted=JSON.parse(localStorage.getItem(VKEY))||{};}catch(e){voted={};}
function save(){try{localStorage.setItem(KEY,JSON.stringify(store));localStorage.setItem(VKEY,JSON.stringify(voted));}catch(e){}}
function counts(id){if(server&&server[id])return server[id];var r=store[id]||[0,0];return [r[0],r[1]];}
function tally(el){
  var id=el.getAttribute("data-id"), c=counts(id), mine=voted[id];
  var s=el.querySelector(".burp-tally");
  s.textContent=(c[0]+c[1])?(c[0]+" Hahaha \u00B7 "+c[1]+" No"+(mine?" \u00B7 you voted":"")):"unrated \u2014 cast the first vote!";
  var ha=el.querySelector(".ha"), no=el.querySelector(".no");
  if(mine){ha.disabled=true;no.disabled=true;ha.title=no.title="You already voted for this strip - one vote per strip.";ha.style.opacity=no.style.opacity="0.55";}
}
function vote(el,choice){
  var id=el.getAttribute("data-id");
  if(voted[id])return;
  voted[id]=choice;
  var r=store[id]||[0,0];
  store[id]=choice==="haha"?[r[0]+1,r[1]]:[r[0],r[1]+1];
  save(); tally(el);
}
document.querySelectorAll(".burp").forEach(function(el){
  tally(el);
  el.querySelector(".ha").onclick=function(){vote(el,"haha");};
  el.querySelector(".no").onclick=function(){vote(el,"no");};
});
// Shared backend: server tallies on load + lock strips this browser already voted for.
if(window.BurpSync&&BurpSync.month){
  var m=location.pathname.match(/(\\d{4})-(\\d{2})\\.html$/);
  if(m){
    BurpSync.month(m[1]+"-"+m[2]).then(function(d){
      if(!d||!d.ok||!d.strips)return;
      server={};
      d.strips.forEach(function(s){server[s.date]=[s.haha,s.no];});
      document.querySelectorAll(".burp").forEach(tally);
    }).catch(function(){});
  }
  var mine=Object.keys(voted);
  if(mine.length&&BurpSync.voted){
    BurpSync.voted(mine.slice(0,40)).then(function(r){
      var d=r&&r.data; if(!d||!d.ok||!d.voted)return;
      d.voted.forEach(function(dt){voted[dt]=voted[dt]||"server";});
      save(); document.querySelectorAll(".burp").forEach(tally);
    }).catch(function(){});
  }
}
})();
</script>"""

# matches the old (local-only) and new (server-backed) inline block alike
PATTERN = re.compile(
    r'<script>\s*\(function\(\)\{\s*var KEY="doesItBurp\.v1".*?\}\)\(\);\s*</script>',
    re.S,
)

NEW_MARKER = 'var KEY="doesItBurp.v1", VKEY="doesItBurp.voted.v1"'


def upgrade_page(path: Path, dry: bool) -> bool:
    text = path.read_text(encoding="utf-8")
    if NEW_MARKER in text:
        return False
    new, n = PATTERN.subn(lambda _m: NEW_BLOCK, text, count=1)
    if n == 0:
        print(f"  !! {path.relative_to(ROOT)}: no doesItBurp inline block found")
        return False
    if not dry:
        path.write_text(new, encoding="utf-8")
    return True


def upgrade_generator(dry: bool) -> bool:
    gen = ROOT / "recreate_garfield_archive.py"
    text = gen.read_text(encoding="utf-8")
    if NEW_MARKER in text:
        return False
    head = 'BURP_MONTH_SCRIPT = """'
    i = text.index(head)
    j = text.index('"""', i + len(head))
    new = text[:i] + head + NEW_BLOCK + text[j + 3:]
    if not dry:
        gen.write_text(new, encoding="utf-8")
    return True


def main() -> None:
    dry = "--dry-run" in sys.argv
    n = 0
    for page in sorted(ARCHIVE.glob("*/*.html")):
        if upgrade_page(page, dry):
            n += 1
            print(f"  upgraded: {page.relative_to(ROOT)}")
    if upgrade_generator(dry):
        print("  upgraded: recreate_garfield_archive.py (BURP_MONTH_SCRIPT)")
    print(f"{n} month page(s) upgraded{' (dry run)' if dry else ''}.")


if __name__ == "__main__":
    main()
