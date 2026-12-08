"""Single home for the site chrome (header/footer + chrome CSS/JS fragments).

Every generated page's shared navigation, footer and chrome fragments live
here, and BOTH generators import them:

  * recreate_garfield_archive.py -> pagegen.build_archive_html
    (archive index + 583 month pages + copyright page)
  * build_burp_page.py -> archive/burp.html (chrome markers in its TEMPLATE)

The hand-written static pages (archive/behind-the-burps.html,
archive/privacy.html) still carry their own copies of the header/footer;
converting them to generator output is future work (see GOAL.md).

RULE: change chrome HERE, never in a generated page or a template. Then run
the rebuild + drift guard so all 588 pages regenerate in one commit:
    python recreate_garfield_archive.py --output-dir archive --rebuild-index
    git diff --exit-code -- archive/
"""

SITE_HEADER_CSS = """
    .site-header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 0.75rem 1rem; padding: 0.75rem 1rem; margin-bottom: 1.5rem;
      background: #fff; border: 1px solid #ddd; border-radius: 10px;
      box-shadow: 0 1px 3px rgba(0,0,0,.05);
    }
    .site-header .brand {
      font-weight: bold; font-size: 1.05rem; color: #222; text-decoration: none;
    }
    .site-header .brand:hover { color: #1565c0; }
    .site-header .nav-links {
      display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem 0.75rem;
    }
    .site-header .nav-links a {
      color: #0645ad; text-decoration: none; padding: 0.32rem 0.6rem; border-radius: 6px; font-size: 0.94rem;
    }
    .site-header .nav-links a:hover { background: #eef4ff; }
    .site-header .nav-links a.active { font-weight: bold; background: #eef4ff; color: #0b3c91; }
    .site-header .nav-links a.nav-cta {
      color: #fff; font-weight: bold; padding: 0.42rem 0.9rem; border-radius: 8px;
      background: linear-gradient(180deg, #2176d2, #1565c0);
      box-shadow: 0 2px 5px rgba(21,101,192,.28);
      transition: transform .08s ease, filter .12s ease;
    }
    .site-header .nav-links a.nav-cta:hover {
      background: linear-gradient(180deg, #2176d2, #1565c0);
      filter: brightness(1.08); transform: translateY(-1px);
    }
""".strip("\n")


# Hall of Burp (archive index): compact live leaderboards fed by the shared
# Worker tally via assets/js/voting-client.js. Kept as plain (non-f-string)
# constants so the JS/CSS braces need no doubling, and interpolated into the
# index template below. Dark-mode overrides live in assets/css/theme.css.
HALL_CSS = """
    .hall { margin-top: 1.8rem; }
    .hall-note { color: #555; font-size: 0.92rem; margin: 0 0 0.8rem; }
    .hall-boards { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.9rem; }
    .hall-board { background: #fff; border: 1px solid #ddd; border-radius: 8px; padding: 0.9rem 1rem; }
    .hall-board h3 { margin: 0 0 0.5rem; font-size: 0.85rem; letter-spacing: 0.05em; text-transform: uppercase; color: #b00; }
    .hall-board ol { margin: 0; padding-left: 1.3rem; font-size: 0.92rem; line-height: 1.75; }
    .hall-board li span { color: #777; }
""".strip("\n")

HALL_SCRIPT = r"""
// Hall of Burp: compact top-5 leaderboards on the archive index, fed by the
// shared Worker tally (assets/js/voting-client.js). Entries link to the
// strip's month page anchor (YYYY/YYYY-MM.html#YYYY-MM-DD), same deep-link
// pattern as the full boards on burp.html. Error/unavailable states render
// a visible message - never a silently empty list.
(function () {
  function $(id) { return document.getElementById(id); }
  function esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); }
  function row(s, tail) {
    var d = /^\d{4}-\d{2}-\d{2}$/.test(s.date) ? s.date : "";
    var label = d ? '<a href="' + d.slice(0, 4) + "/" + d.slice(0, 7) + '.html#' + d + '">' + d + "</a>" : esc(String(s.date || ""));
    return "<li>" + label + " <span>&middot; " + tail + "</span></li>";
  }
  function rowsOf(d) {
    if (!d || !d.ok) return null;
    var b = d.board || d.rows || d.items;
    return Array.isArray(b) ? b : null;
  }
  function render(id, rows, emptyMsg, fmt) {
    var el = $(id);
    if (!el) return;
    if (rows === null) { el.innerHTML = "<li>unavailable right now &mdash; try reloading.</li>"; return; }
    if (!rows.length) { el.innerHTML = "<li>" + emptyMsg + "</li>"; return; }
    el.innerHTML = rows.slice(0, 5).map(fmt).join("");
  }
  function byCount(field) {
    return function (a, b) {
      var c = (b[field] || 0) - (a[field] || 0);
      return c !== 0 ? c : String(a.date).localeCompare(String(b.date));
    };
  }
  function tail(s) { return "Haha " + (s.haha || 0) + " &middot; No " + (s.no || 0); }
  function load() {
    if (!window.BurpSync || !BurpSync.leaderboard) {
      render("hallHaha", null); render("hallNo", null); render("hallElo", null);
      return;
    }
    BurpSync.leaderboard("burp").then(function (d) {
      var rows = rowsOf(d);
      if (rows === null) { render("hallHaha", null); render("hallNo", null); return; }
      var hahas = rows.filter(function (s) { return (s.haha || 0) > 0; }).sort(byCount("haha"));
      var nos = rows.filter(function (s) { return (s.no || 0) > 0; }).sort(byCount("no"));
      render("hallHaha", hahas, "no Hahas yet &mdash; cast the first vote!", function (s) { return row(s, tail(s)); });
      render("hallNo", nos, "no Nos yet &mdash; cast the first vote!", function (s) { return row(s, tail(s)); });
    }).catch(function () { render("hallHaha", null); render("hallNo", null); });
    BurpSync.leaderboard("elo").then(function (d) {
      render("hallElo", rowsOf(d), "no duels yet", function (s) {
        return row(s, s.elo + " Elo (" + (s.wins || 0) + "&ndash;" + (s.losses || 0) + ")");
      });
    }).catch(function () { render("hallElo", null); });
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", load);
  else load();
})();
""".strip("\n")


def site_header(home_rel: str, active: str = "") -> str:
    """Shared top navigation header highlighting Burp vs. Burp across all pages."""
    def cls(name: str, extra: str = "") -> str:
        parts = [extra] if extra else []
        if active == name:
            parts.append("active")
        return f' class="{" ".join(parts)}"' if parts else ""

    def cur(name: str) -> str:
        return ' aria-current="page"' if active == name else ""

    return f"""<header class="site-header">
    <a class="brand" href="{home_rel}index.html">Burpified Garfield Library</a>
    <nav class="nav-links" aria-label="Primary navigation">
      <a href="{home_rel}index.html"{cls("index")}{cur("index")}>Archive Index</a>
      <a href="{home_rel}burp.html"{cls("burp", "nav-cta")}{cur("burp")}>Burp vs. Burp</a>
      <a href="{home_rel}privacy.html"{cls("privacy")}{cur("privacy")}>Privacy</a>
      <a href="{home_rel}copyright.html"{cls("copyright")}{cur("copyright")}>Copyright</a>
      <a href="{home_rel}behind-the-burps.html"{cls("behind")}{cur("behind")}>Behind the Burps</a>
    </nav>
  </header>"""


def site_footer(home_rel: str) -> str:
    """Prominent footer with Copyright & Takedown link (home_rel: path prefix to site root)."""
    return f"""<footer style="margin-top: 3rem; padding: 1.25rem 1rem; border-top: 3px solid #b00; background: #fff; text-align: center;">
    <strong style="font-size: 1.05rem;"><a href="{home_rel}copyright.html" style="color: #b00;">Copyright &amp; Takedown</a></strong>
    <br><span style="color: #555; font-size: 0.85rem;">Garfield &copy; Jim Davis / Paws, Inc. Strips shown in altered/transformative form.</span>
    <span style="display: block; margin-top: 0.4rem; color: #555; font-size: 0.85rem;"><a href="{home_rel}copyright.html">Rights &amp; removal info</a> &middot; <a href="{home_rel}privacy.html">Privacy</a> &middot; <a href="{home_rel}index.html">Archive Index</a> &middot; <a href="{home_rel}burp.html">Burp vs. Burp</a> &middot; <a href="{home_rel}behind-the-burps.html">Behind the Burps</a></span>
    <div id="vote-breakdown" class="vote-breakdown" data-vote-breakdown></div>
  </footer>"""


# Shared per-strip "Does it Burp?" voting script (plain string: single braces OK).
# Uses localStorage key "doesItBurp.v1" so month pages and burp.html share votes.
# The month pages no longer carry a bespoke voting script: the shared
# "Does it burp?" widget lives in assets/js/voting-client.js (markup contract
# .burp[data-id] > .burp-q + .ha + .no + .burp-tally), which binds every
# widget at boot, paints local state, repaints from shared counts, and runs
# the server-first vote flow. Kept as an empty constant so the template
# reference stays valid.
BURP_MONTH_SCRIPT = ""


# ---------------------------------------------------------------------------
# Burp arena page variants (imported by build_burp_page.py)
#
# archive/burp.html is dark-mode-self-contained (inline :root variables that
# html.dark overrides) and omits self-referential nav/footer links, so its
# header/footer differ from the canonical month-page chrome above. They live
# here -- not in the template -- so ALL chrome fragments have one home.
# build_burp_page.py swaps them into its TEMPLATE via the
# /*==HEADER_CSS==*/, /*==FOOTER_CSS==*/, /*==SITE_HEADER==*/,
# /*==BURP_FOOTER==*/ markers; the header markup comes from
# site_header("", "burp") above (the "burp" active state is what produces
# class="nav-cta active" aria-current="page" on the CTA link).
# ---------------------------------------------------------------------------

BURP_HEADER_CSS = """    .site-header {
      display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
      gap: 0.75rem 1rem; padding: 0.75rem 1rem; margin-bottom: 1.5rem;
      background: var(--card); border: 1px solid var(--line); border-radius: 10px;
      box-shadow: 0 1px 3px rgba(0,0,0,.05);
    }
    .site-header .brand { font-weight: bold; font-size: 1.05rem; color: var(--fg); text-decoration: none; }
    .site-header .brand:hover { color: var(--accent); }
    .site-header .nav-links { display: flex; flex-wrap: wrap; align-items: center; gap: 0.4rem 0.75rem; }
    .site-header .nav-links a { color: var(--link); text-decoration: none; padding: 0.32rem 0.6rem; border-radius: 6px; font-size: 0.94rem; }
    .site-header .nav-links a:hover { background: var(--kbd); }
    .site-header .nav-links a.nav-cta {
      color: #fff; font-weight: bold; padding: 0.42rem 0.9rem; border-radius: 8px;
      background: linear-gradient(180deg, var(--accent-hi), var(--accent));
      box-shadow: 0 2px 5px rgba(21,101,192,.28);
    }
    .site-header .nav-links a.nav-cta:hover { filter: brightness(1.08); }"""

BURP_FOOTER_CSS = """    footer { margin-top: 3rem; padding: 1.25rem 1rem; border-top: 3px solid #b00; text-align: center; color: var(--mut); font-size: 0.9rem; }"""

BURP_FOOTER = """<footer>
    <span style="display: block;">Garfield &copy; Jim Davis / Paws, Inc. Strips shown in altered/transformative form.</span>
    <span style="display: block; margin-top: 0.4rem;"><a href="copyright.html">Rights &amp; removal info</a> &middot; <a href="privacy.html">Privacy</a> &middot; <a href="index.html">Archive Index</a> &middot; <a href="behind-the-burps.html">Behind the Burps</a></span>
    <div id="vote-breakdown" class="vote-breakdown" data-vote-breakdown></div>
  </footer>"""
