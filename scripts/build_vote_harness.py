"""Rebuild qa_archive/vote_debug/harness_new.html from the current working-tree
month page (archive/2026/2026-12.html) with:

  - a fixed single-line error-capture hook. The previous copy of the hook had a
    RAW newline inside join("\n") instead of the two-character escape, which
    made the hook script itself a SyntaxError ("Invalid or unexpected token",
    line 1 col ~409) so it never captured anything.
  - relative paths rewritten for the qa_archive/vote_debug/ location so strip
    images, css, js and nav links resolve from there. The directory sits two
    levels below the repo root (same depth as archive/2026/), so the pages'
    own ../../assets/... references already resolve untouched.

Re-run after any change to the month-page template or voting script:
    python scripts/build_vote_harness.py
"""
import re

SRC = 'archive/2026/2026-12.html'
OUT = 'qa_archive/vote_debug/harness_new.html'

# Single-line hook; the \n below must stay a literal backslash-n in the output.
HOOK = (
    '<script>window.__errs=[];'
    'window.addEventListener("error",function(ev){'
    # Resource load failures fire a plain Event (no message/lineno) on the
    # element; only real script errors are ErrorEvents. Capturing both would
    # fill the banner with "undefined @ line undefined:undefined" noise.
    'if(!(ev instanceof ErrorEvent))return;'
    'window.__errs.push(String(ev.message)+" @ line "+ev.lineno+":"+ev.colno);'
    'var d=document.getElementById("errlog")||document.createElement("pre");'
    'd.id="errlog";'
    'd.style.cssText="position:fixed;top:0;left:0;z-index:999;background:#b00;'
    'color:#fff;padding:8px;font:12px monospace;white-space:pre-wrap;max-width:100vw;";'
    'd.textContent=window.__errs.join("\\n");'
    'document.body.appendChild(d);},true);</script>'
)


def main():
    src = open(SRC, encoding='utf-8').read()
    i = src.find('<head>')
    assert i != -1, SRC + ' has no <head>'
    src = src[:i + 6] + '\n  ' + HOOK + src[i + 6:]

    # --- path rewrites for running from qa_archive/vote_debug/ ---
    src = src.replace('src="strips/', 'src="../../archive/2026/strips/')
    for p in ('index.html', 'burp.html', 'privacy.html',
              'copyright.html', 'behind-the-burps.html'):
        src = src.replace('href="../%s"' % p, 'href="../../archive/%s"' % p)
    src = re.sub(r'href="(2026-\d\d\.html)"', r'href="../../archive/2026/\1"', src)
    src = src.replace('href="../2026/2026-11.html"',
                      'href="../../archive/2026/2026-11.html"')

    open(OUT, 'w', encoding='utf-8', newline='').write(src)

    # --- sanity checks on what we just wrote ---
    hook_lines = [l for l in src.splitlines() if '__errs' in l]
    assert len(hook_lines) == 1 and 'join("\\n")' in hook_lines[0], \
        'hook is not a single clean line with an escaped newline'
    assert '})();' in src, 'month voting IIFE is not closed'
    assert 'src="../../archive/2026/strips/' in src, 'strip paths not rewritten'
    print('rebuilt %s (%d bytes)' % (OUT, len(src)))


if __name__ == '__main__':
    main()
