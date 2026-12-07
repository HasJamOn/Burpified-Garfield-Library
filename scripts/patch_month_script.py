"""One-off: replace the inline month-page voting script with the corrected
BURP_MONTH_SCRIPT template (optimistic UI + proper IIFE close).
Run: python scripts/patch_month_script.py"""
import re, glob, os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
src = open(os.path.join(ROOT, "recreate_garfield_archive.py"), encoding="utf-8").read()
m = re.search(r'BURP_MONTH_SCRIPT = """(.*?)"""\n', src, re.S)
assert m, "template not found"
new_block = m.group(1).rstrip("\n")
assert new_block.startswith("<script>") and new_block.endswith("</script>")
assert "})();" in new_block, "IIFE close missing in template"

old_start = '<script>\n(function(){\nvar KEY="doesItBurp.v1", VKEY='
old_end = '})();\n</script>'

files = sorted(glob.glob(os.path.join(ROOT, "archive", "[0-9][0-9][0-9][0-9]",
                                       "[0-9][0-9][0-9][0-9]-[0-9][0-9].html")))
patched, bad = 0, []
for f in files:
    t = open(f, encoding="utf-8", newline="").read()
    crlf = "\r\n" in t
    i = t.find(old_start.replace("\n", "\r\n") if crlf else old_start)
    if i < 0:
        bad.append((os.path.basename(f), "start"))
        continue
    j = t.find(old_end.replace("\n", "\r\n") if crlf else old_end, i)
    if j < 0 or t.count(old_end, i) > 1:
        bad.append((os.path.basename(f), "end"))
        continue
    j += len(old_end.replace("\n", "\r\n") if crlf else old_end)
    blk = new_block.replace("\n", "\r\n") if crlf else new_block
    t2 = t[:i] + blk + t[j:]
    open(f, "w", encoding="utf-8", newline="").write(t2)
    patched += 1
print("patched:", patched, "of", len(files), "bad:", bad[:5])
sys.exit(1 if bad else 0)
