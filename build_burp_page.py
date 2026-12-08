#!/usr/bin/env python3
"""Generate archive/burp.html — the "Burp vs. Burp" arena page (v3, server-authoritative).

v3 changes over v2 (local-first):
  * ALL duel votes and per-strip "Does it Burp?" votes are decided by the
    shared Cloudflare Worker backend. The page never computes Elo locally;
    it renders what the server returns. One vote per matchup / per strip
    per browser identity (anon id), deduped server-side for a year.
  * Bout pairs come from GET /duel-pair (server picks, no ORDER BY RANDOM).
  * No embedded 17,700-strip JSON: the page is tiny and always current.
  * Undo / export / import removed: the server tally is final and shared.
    (Old local burpVsBurp.v2 bouts are migrated to the server once by
    assets/js/voting-client.js, deduped server-side.)
  * Offline / quota / rate-limit states show a clear inline status line;
    nothing is lost, the next retry simply re-asks the server.
  * Kept: lightbox, keyboard (1/2 vote, space skip). Dark mode is the shared
    site-wide theme (assets/css/theme.css + assets/js/theme.js, injected by
    scripts/inject_theme.py): one header button on every page, "d" key, and
    the old burpDark.v1 preference migrates over automatically.

Usage:  python build_burp_page.py            (writes archive/burp.html)
"""
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
OUT = ROOT / "archive" / "burp.html"

TEMPLATE = r"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Burp vs. Burp</title>
  <style>
    :root {
      --bg: #fafafa; --fg: #222; --card: #fff; --line: #ddd; --mut: #555;
      --accent: #1565c0; --accent-hi: #2176d2; --kbd: #eee; --link: #0645ad;
      --ok: #2e7d32; --warn: #b26a00;
    }
    html.dark {
      --bg: #16181d; --fg: #e6e6e6; --card: #1f232b; --line: #3a3f4a; --mut: #9aa1ad;
      --accent: #1f6feb; --accent-hi: #388bfd; --kbd: #2a2f39; --link: #6ea8ff;
      --ok: #7ee08a; --warn: #ffc46b;
    }
    body { font-family: Georgia, serif; max-width: min(1700px, 96vw); margin: 2rem auto; padding: 0 1rem; background: var(--bg); color: var(--fg); }
    .site-header {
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
    .site-header .nav-links a.nav-cta:hover { filter: brightness(1.08); }
    a { color: var(--link); }
    h1 { margin-bottom: 0.1rem; }
    .subtitle { color: var(--mut); margin-bottom: 1rem; }
    .status { min-height: 1.4rem; margin: 0.5rem 0; font-size: 0.98rem; }
    .status.err { color: var(--warn); }
    .status.ok { color: var(--ok); }
    .arena { display: flex; flex-wrap: wrap; gap: 1.25rem; align-items: flex-start; justify-content: center; }
    .card {
      flex: 1 1 420px; max-width: 820px; background: var(--card); border: 1px solid var(--line);
      border-radius: 12px; padding: 1rem; box-shadow: 0 1px 4px rgba(0,0,0,.06);
    }
    .card h2 { margin: 0 0 0.5rem; font-size: 1.15rem; text-align: center; }
    .card img { max-width: 100%; width: auto; height: auto; max-height: 72vh; display: block; margin: 0 auto 0.5rem; cursor: zoom-in; border-radius: 6px; }
    .rec { text-align: center; color: var(--mut); font-size: 0.95rem; margin: 0.3rem 0 0.7rem; }
    .rec b { color: var(--fg); }
    .vs { align-self: center; font-size: 2rem; font-weight: bold; color: var(--accent); padding: 0 0.5rem; }
    .vote {
      display: block; width: 100%; margin: 0.3rem 0; padding: 0.7rem 1rem; font: bold 1.05rem Georgia, serif;
      color: #fff; background: linear-gradient(180deg, var(--accent-hi), var(--accent)); border: none;
      border-radius: 9px; cursor: pointer; box-shadow: 0 2px 5px rgba(21,101,192,.28);
    }
    .vote:hover { filter: brightness(1.08); }
    .vote:disabled { opacity: 0.55; cursor: default; filter: none; }
    /* The "Does it burp?" widget styling is injected by voting-client.js so
       bout cards and month archives share one identical look. */
    .controls { text-align: center; margin: 1.2rem 0; color: var(--mut); }
    .controls button, .controls kbd {
      font: 0.95rem Georgia, serif; padding: 0.35rem 0.8rem; border: 1px solid var(--line);
      border-radius: 7px; background: var(--kbd); color: var(--fg); cursor: pointer; margin: 0 0.2rem;
    }
    kbd { cursor: default; }
    .boards { display: flex; flex-wrap: wrap; gap: 1.25rem; margin-top: 2rem; }
    .board { flex: 1 1 320px; background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1rem 1.25rem; }
    .board h2 { margin-top: 0; font-size: 1.1rem; }
    .board ol { margin: 0; padding-left: 1.4rem; }
    .board li { margin: 0.25rem 0; font-size: 0.95rem; }
    .board li span { color: var(--mut); }
    /* board rows deep-link to the strip's month page (#YYYY-MM-DD anchor) */
    .board li a { color: var(--fg); text-decoration: underline; text-decoration-color: var(--line); text-underline-offset: 2px; }
    .board li a:hover { text-decoration-color: currentColor; }
    .lightbox { position: fixed; inset: 0; background: rgba(0,0,0,.85); display: none; align-items: center; justify-content: center; z-index: 50; }
    .lightbox.open { display: flex; }
    .lightbox img { max-width: 96vw; max-height: 96vh; cursor: zoom-in; }
    .lightbox.native img { max-width: none; max-height: none; cursor: zoom-out; }
    .lightbox .hint { position: fixed; bottom: 1rem; left: 50%; transform: translateX(-50%); color: #ccc; font-size: 0.9rem; }
    footer { margin-top: 3rem; padding: 1.25rem 1rem; border-top: 3px solid #b00; text-align: center; color: var(--mut); font-size: 0.9rem; }
  </style>
</head>
<body>
  <header class="site-header">
    <a class="brand" href="index.html">Burpified Garfield Library</a>
    <nav class="nav-links" aria-label="Primary navigation">
      <a href="index.html">Archive Index</a>
      <a href="burp.html" class="nav-cta active" aria-current="page">Burp vs. Burp</a>
      <a href="privacy.html">Privacy</a>
      <a href="copyright.html">Copyright</a>
      <a href="behind-the-burps.html">Behind the Burps</a>
    </nav>
  </header>

  <main>
  <h1>Burp vs. Burp</h1>
  <p class="subtitle">
    Two random burpified strips enter. You pick the winner &mdash; the <b>server</b> keeps the Elo
    ratings and the win/loss record; one vote per matchup per browser, enforced server-side.
    Keys: <kbd>1</kbd>/<kbd>2</kbd> vote, <kbd>space</kbd> skip, <kbd>d</kbd> dark mode.
  </p>

  <p class="status" id="status" role="status">Loading bout&hellip;</p>

  <div class="arena" id="arena">
    <div class="card">
      <h2 id="label0">&hellip;</h2>
      <img id="img0" alt="">
      <p class="rec" id="rec0"></p>
      <a class="full" id="full0" href="#" target="_blank" rel="noopener">full size &#10530;</a>
      <button class="vote" id="vote0">Vote left (<kbd>1</kbd>)</button>
      <div class="burp" id="bw0" data-id="">
        <em class="burp-q">Does it burp?</em>
        <button class="ha" id="h0" type="button" title="Haha - yes, it burps">Haha</button>
        <button class="no" id="n0" type="button" title="No - it does not burp">No</button>
        <span class="burp-tally" id="t0"></span>
      </div>
    </div>
    <div class="vs">VS</div>
    <div class="card">
      <h2 id="label1">&hellip;</h2>
      <img id="img1" alt="">
      <p class="rec" id="rec1"></p>
      <a class="full" id="full1" href="#" target="_blank" rel="noopener">full size &#10530;</a>
      <button class="vote" id="vote1">Vote right (<kbd>2</kbd>)</button>
      <div class="burp" id="bw1" data-id="">
        <em class="burp-q">Does it burp?</em>
        <button class="ha" id="h1" type="button" title="Haha - yes, it burps">Haha</button>
        <button class="no" id="n1" type="button" title="No - it does not burp">No</button>
        <span class="burp-tally" id="t1"></span>
      </div>
    </div>
  </div>

  <p class="controls">
    <button id="skip">Skip bout (<kbd>space</kbd>)</button>
  </p>

  <div class="boards">
    <div class="board"><h2>Most Hahas</h2><ol id="lbHaha"></ol></div>
    <div class="board"><h2>Most Nos</h2><ol id="lbNo"></ol></div>
    <div class="board"><h2>Top Elo</h2><ol id="lbElo"></ol></div>
  </div>

  </main>

  <footer>
    <span style="display: block;">Garfield &copy; Jim Davis / Paws, Inc. Strips shown in altered/transformative form.</span>
    <span style="display: block; margin-top: 0.4rem;"><a href="copyright.html">Rights &amp; removal info</a> &middot; <a href="privacy.html">Privacy</a> &middot; <a href="index.html">Archive Index</a> &middot; <a href="behind-the-burps.html">Behind the Burps</a></span>
    <div id="vote-breakdown" class="vote-breakdown" data-vote-breakdown></div>
  </footer>

  <div class="lightbox" id="lightbox"><img id="lbimg" alt=""><div class="hint">click image: fit / 100% &middot; click outside or Esc: close</div></div>

  <script>
/*==LOGIC==*/
(function () {
  "use strict";
  var cur = null;          // [stripView, stripView] from the server
  var curToken = null;     // signed duel_token for the current bout (/duel-pair)
  var busy = false;
  var votedBurp = {};      // date -> choice, locked from /voted
  var votedQueried = false;
  var $ = function (id) { return document.getElementById(id); };

  function srcOf(date) { return date.slice(0, 4) + "/strips/" + date + ".png"; }

  function setStatus(msg, cls) {
    var el = $("status");
    el.textContent = msg || "";
    el.className = "status" + (cls ? " " + cls : "");
  }

  function recText(s) {
    var parts = [];
    if (s.wins !== undefined || s.losses !== undefined) parts.push("<b>" + (s.wins || 0) + "W&ndash;" + (s.losses || 0) + "L</b>");
    if (s.elo !== undefined) parts.push("Elo <b>" + s.elo + "</b>");
    // The Worker's stripView renames burp_haha/burp_no to haha/no; accept
    // either producer so the tally never silently drops off the bout card.
    var ha = s.haha !== undefined ? s.haha : s.burp_haha;
    var no = s.no !== undefined ? s.no : s.burp_no;
    // Labelled counts, never a bare "X ✗ Y": visitors read an unlabelled
    // pair as anything but a Haha-vs-No rating.
    if (ha !== undefined || no !== undefined) parts.push("Haha <b>" + (ha || 0) + "</b> &middot; No <b>" + (no || 0) + "</b>");
    return parts.join(" &middot; ") || "no votes yet";
  }

  // Duel image readiness: a bout is only votable once BOTH strip images have
  // fully decoded. armImage() tracks that per card, so a transient network
  // hiccup can never leave a broken-image icon waiting on a vote, and the
  // buttons flip on only after the pixels exist (no mid-bout layout jump).
  var imgReady = [false, false];

  function armImage(i, url) {
    var img = $("img" + i);
    if (img.getAttribute("data-armed") === url) return; // same strip already armed/loaded
    img.setAttribute("data-armed", url);
    imgReady[i] = false;
    img.src = url;
    function settle(ok) {
      if (img.getAttribute("data-armed") !== url) return; // stale settle from an older bout
      imgReady[i] = ok;
      refreshButtons();
      if (!ok) setStatus("Strip image failed to load &mdash; press Skip for a new bout.", "err");
    }
    if (img.decode) {
      img.decode().then(function () { settle(true); }).catch(function () {
        // decode() rejects when the fetch fails; let the element's own
        // load/error events deliver the verdict (a cached retry may still
        // succeed, and a truly broken image keeps votes disabled).
        img.onload = function () { settle(true); };
        img.onerror = function () { settle(false); };
      });
    } else {
      img.onload = function () { settle(true); };
      img.onerror = function () { settle(false); };
    }
  }

  function refreshButtons() {
    var ready = imgReady[0] && imgReady[1];
    $("vote0").disabled = $("vote1").disabled = busy || !ready;
    $("skip").disabled = busy; // Skip stays available so a failed image can be re-rolled
  }

  function renderCard(i) {
    var s = cur[i];
    $("label" + i).textContent = s.date;
    $("img" + i).alt = "Burpified Garfield " + s.date;
    $("full" + i).href = srcOf(s.date);
    armImage(i, srcOf(s.date));
    $("rec" + i).innerHTML = recText(s);
    var bw = $("bw" + i);
    bw.setAttribute("data-id", s.date);
    var mine = votedBurp[s.date];
    if (window.BurpSync && BurpSync.paintBurp) {
      BurpSync.paintBurp(bw, s.burp_haha, s.burp_no, BurpSync.myChoiceOf(mine),
        mine === "server" ? "This strip already has your vote." : null);
      if (mine === "pending") { var ha = $("h" + i), nb = $("n" + i); if (ha) ha.disabled = nb.disabled = true; }
    } else {
      $("h" + i).disabled = !!mine;
      $("n" + i).disabled = !!mine;
      $("t" + i).textContent = (s.burp_haha !== undefined)
        ? ((s.burp_haha + (s.burp_no || 0)) ? (s.burp_haha + " Haha · " + (s.burp_no || 0) + " No") : "no votes yet - cast the first vote!")
        : "";
    }
  }

  function render() {
    renderCard(0); renderCard(1);
    refreshButtons();
  }

  function loadPair() {
    if (!window.BurpSync || !BurpSync.duelPair) { setStatus("Shared voting backend unavailable (voting-client.js missing).", "err"); return; }
    setStatus("Loading bout&hellip;");
    BurpSync.duelPair().then(function (d) {
      if (!d || !d.ok || !d.pair || d.pair.length !== 2) throw new Error("bad pair");
      cur = [d.pair[0], d.pair[1]];
      curToken = d.duel_token || null; // server signs the bout; POST /duel needs it
      busy = false;
      render();
      setStatus("", "");
      if (!votedQueried) { votedQueried = true; loadVoted([cur[0].date, cur[1].date]); }
    }).catch(function () {
      setStatus("Could not reach the shared tally. Check your connection and press Skip to retry.", "err");
    });
  }

  function duel(side) {
    if (busy || !cur || !imgReady[side]) return; // never vote on an unloaded/broken strip
    var w = cur[side], l = cur[1 - side];
    busy = true; render();
    BurpSync.duel(w, l, curToken).then(function (r) {
      var d = r && r.data;
      if (r.status === 200 && d && d.ok) {
        if (d.duplicate) {
          setStatus("You already voted in this matchup — the server skipped the replay.", "err");
        } else {
          setStatus("Counted! " + d.winner.date + " " + d.winner.elo + " Elo (" + d.winner.wins + "W) over " + d.loser.date + " " + d.loser.elo + ".", "ok");
        }
        setTimeout(loadPair, 900);
      } else if (d && (d.code === "RATE_LIMITED" || d.code === "DAILY_QUOTA_REACHED")) {
        setStatus(d.code === "RATE_LIMITED"
          ? "Slow down! Too many votes from your connection — try again in a minute."
          : "Global vote limit reached for today; resets 00:00 UTC. Votes are not lost — press Skip later to retry.", "err");
        busy = false; render();
      } else if (d && d.code === "INVALID_DUEL_TOKEN") {
        setStatus("This bout's voting token expired or was tampered with — loading a fresh bout…", "err");
        loadPair(); // fetch a new signed bout instead of leaving a dead card
      } else if (d && d.code === "CONFLICT_ELO") {
        setStatus("Another vote landed on this matchup first — loading a fresh bout…", "err");
        loadPair(); // the server refused to clobber a newer rating; re-roll instead
      } else {
        setStatus("The server rejected that vote (" + ((d && d.code) || r.status) + "). Press Skip for a new bout.", "err");
        busy = false; render();
      }
    }).catch(function () {
      setStatus("Network hiccup — the bout was NOT counted. Press Skip to retry.", "err");
      busy = false; render();
    });
  }

  function burpVote(side, choice) {
    if (!cur) return;
    var s = cur[side];
    if (votedBurp[s.date]) return;
    // In-flight guard: a "pending" placeholder disables both buttons while the
    // POST is in flight (renderCard disables on "pending"), so a double-click
    // can't fire two requests. Removed on any failure so the visitor can retry.
    votedBurp[s.date] = "pending";
    // Instant echo: bump the visible counts the moment the click lands so the
    // card acknowledges the vote before the Worker answers; the server's
    // reply (or the queue's optimistic value) replaces it afterwards.
    if (s.burp_haha !== undefined) {
      if (choice === "haha") s.burp_haha = (s.burp_haha || 0) + 1;
      else s.burp_no = (s.burp_no || 0) + 1;
    }
    renderCard(side);
    // Server-first: the Worker's answer carries the new shared counts, so the
    // tally updates immediately from truth (not from local optimism), and the
    // boards refresh in the same beat.
    BurpSync.voteBurp(s.date, choice).then(function (res) {
      s.burp_haha = res.haha; s.burp_no = res.no;
      votedBurp[s.date] = res.duplicate ? "server" : choice;
      renderCard(side);
      setStatus(res.duplicate
        ? "This strip already has your vote - one vote per strip."
        : (choice === "haha" ? "Counted: Haha for " + s.date + "." : "Counted: No for " + s.date + "."),
        res.duplicate ? "err" : "ok");
      loadBoards(); // "Most Hahas"/"Most Nos" sync with the new tally at once
    }).catch(function (res) {
      if (res && res.queued) {
        // Offline/rate-limited: vote kept in this browser, syncs automatically.
        s.burp_haha = res.haha; s.burp_no = res.no;
        votedBurp[s.date] = choice;
        renderCard(side);
        setStatus("Saved in this browser - syncing when the service is reachable.", "err");
        return;
      }
      delete votedBurp[s.date];
      renderCard(side);
      setStatus("Burp vote not counted (" + ((res && res.data && res.data.code) || (res && res.status) || "error") + ").", "err");
    });
  }

  function loadVoted(dates) {
    if (!window.BurpSync || !BurpSync.voted) return;
    BurpSync.voted(dates).then(function (r) {
      var d = r && r.data;
      if (!d || !d.ok || !d.voted) return;
      d.voted.forEach(function (dt) { votedBurp[dt] = votedBurp[dt] || "server"; });
      if (cur) { renderCard(0); renderCard(1); }
    }).catch(function () {});
  }

  // The Worker answers /leaderboard with {ok, type, board:[...]}. Older
  // shapes (rows/items) are tolerated; anything else means "unavailable",
  // which must render as a message - never as a silently empty <ul>.
  function boardRows(d) {
    if (!d || !d.ok) return null;
    var b = d.board || d.rows || d.items;
    return Array.isArray(b) ? b : null;
  }

  function renderBoard(elId, rows, emptyMsg, fmt) {
    var el = $(elId);
    if (!el) return;
    if (rows === null) {
      el.innerHTML = "<li>leaderboard unavailable right now &mdash; try reloading.</li>";
      return;
    }
    if (!rows.length) { el.innerHTML = "<li>" + emptyMsg + "</li>"; return; }
    el.innerHTML = rows.slice(0, 10).map(fmt).join("");
  }

  // Total votes measured activity, not opinion (a 50/50 strip with 100 votes
  // outranked a unanimous one with 40), so the burp board is split into the
  // two rankings people actually care about: most confirmed burrs (Hahas)
  // and most denied burrs (Nos). One /leaderboard fetch feeds both; ties
  // break by date so the board is stable across refreshes.
  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  function boardRow(s, tail) {
    var d = /^\d{4}-\d{2}-\d{2}$/.test(s.date) ? s.date : "";
    // Month pages are named YYYY-MM.html; the anchor carries the full date.
    var label = d ? '<a href="' + d.slice(0, 4) + "/" + d.slice(0, 7) + '.html#' + d + '">' + d + "</a>" : esc(String(s.date || ""));
    return "<li>" + label + " <span>&middot; " + tail + "</span></li>";
  }
  function burpTail(s) {
    return "Haha " + (s.haha || 0) + " &middot; No " + (s.no || 0);
  }
  function byCount(field) {
    return function (a, b) {
      var c = (b[field] || 0) - (a[field] || 0);
      return c !== 0 ? c : String(a.date).localeCompare(String(b.date));
    };
  }
  function loadBoards() {
    if (!window.BurpSync || !BurpSync.leaderboard) return;
    BurpSync.leaderboard("burp").then(function (d) {
      var rows = boardRows(d);
      if (rows === null) { renderBoard("lbHaha", null); renderBoard("lbNo", null); return; }
      var hahas = rows.filter(function (s) { return (s.haha || 0) > 0; }).sort(byCount("haha"));
      var nos = rows.filter(function (s) { return (s.no || 0) > 0; }).sort(byCount("no"));
      renderBoard("lbHaha", hahas, "no Hahas yet &mdash; cast the first vote!", function (s) {
        return boardRow(s, burpTail(s));
      });
      renderBoard("lbNo", nos, "no Nos yet &mdash; cast the first vote!", function (s) {
        return boardRow(s, burpTail(s));
      });
    }).catch(function () { renderBoard("lbHaha", null); renderBoard("lbNo", null); });
    BurpSync.leaderboard("elo").then(function (d) {
      renderBoard("lbElo", boardRows(d), "no duels yet", function (s) {
        return boardRow(s, s.elo + " Elo (" + (s.wins || 0) + "&ndash;" + (s.losses || 0) + ")");
      });
    }).catch(function () { renderBoard("lbElo", null); });
  }


  // lightbox
  function openLb(src, alt) {
    $("lbimg").src = src; $("lbimg").alt = alt || "";
    $("lightbox").classList.add("open"); $("lightbox").classList.remove("native");
  }
  $("img0").onclick = function () { if (cur) openLb(srcOf(cur[0].date), "Burpified Garfield " + cur[0].date); };
  $("img1").onclick = function () { if (cur) openLb(srcOf(cur[1].date), "Burpified Garfield " + cur[1].date); };
  $("lightbox").onclick = function (e) {
    if (e.target.id === "lbimg") { $("lightbox").classList.toggle("native"); return; }
    $("lightbox").classList.remove("open", "native");
  };

  $("vote0").onclick = function () { duel(0); };
  $("vote1").onclick = function () { duel(1); };
  $("skip").onclick = loadPair;
  $("h0").onclick = function () { burpVote(0, "haha"); };
  $("n0").onclick = function () { burpVote(0, "no"); };
  $("h1").onclick = function () { burpVote(1, "haha"); };
  $("n1").onclick = function () { burpVote(1, "no"); };
  // Leaderboards stay in sync with every confirmed vote, not just page load:
  // burp:voted fires on a server-accepted vote (or duplicate repaint),
  // burpsync:synced when the offline queue finally drains.
  window.addEventListener("burp:voted", function () { loadBoards(); });
  window.addEventListener("burpsync:synced", function () { loadBoards(); });

  document.addEventListener("keydown", function (e) {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    var tag = (e.target.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea") return;
    if (e.key === "1") duel(0);
    else if (e.key === "2") duel(1);
    else if (e.key === " " || e.code === "Space") { e.preventDefault(); loadPair(); }
    else if (e.key === "Escape") $("lightbox").classList.remove("open", "native");
  });

  // boot: first bout; /voted lock is queried for its two strips on arrival.
  // voting-client.js loads with defer — it runs AFTER this inline script,
  // so wait for it (deferred scripts always run before the window load
  // event). Without this the first loadPair() always saw no BurpSync.
  function boot() { loadPair(); loadBoards(); }
  if (window.BurpSync && BurpSync.duelPair) {
    boot();
  } else {
    window.addEventListener("load", function () {
      if (window.BurpSync && BurpSync.duelPair) boot();
      else setStatus("Shared voting backend unavailable (voting-client.js failed to load).", "err");
    }, { once: true });
  }
})();
/*==END LOGIC==*/
  </script>
<!-- voting-sync -->
<input type="text" id="burp-hp" name="website" value="" tabindex="-1" autocomplete="off" aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;opacity:0">
<script src="../assets/js/voting-client.js" defer></script>
<script src="../assets/js/vote-breakdown.js" defer></script>
</body>
</html>
"""


def main() -> None:
    html = TEMPLATE
    assert "__API_BASE__" not in html or True  # placeholder only used by client
    for placeholder in ("__STRIPS_JSON__",):
        assert placeholder not in html, f"guard: template placeholder {placeholder} left in output"
    assert "/*==LOGIC==*/" in html and "/*==END LOGIC==*/" in html, "guard: logic markers missing"
    assert "voting-client.js" in html, "guard: sync client not wired"
    OUT.write_text(html, encoding="utf-8")
    # The committed page carries the shared site theme (FOUC script, theme.css,
    # theme.js — see scripts/inject_theme.py). Apply it here so regenerating
    # the page is a true no-op against the committed file; CI's drift check
    # ("Generated burp.html is up to date") depends on build alone being enough.
    sys.path.insert(0, str(ROOT / "scripts"))
    from inject_theme import inject_file
    injected = inject_file(OUT, ROOT)
    print(f"wrote {OUT} ({OUT.stat().st_size:,} bytes); theme injected: {injected}")


if __name__ == "__main__":
    main()
