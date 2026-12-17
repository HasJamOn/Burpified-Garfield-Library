/**
 * vote-breakdown.js — the footer "Vote Breakdown Bar".
 *
 * A compact horizontal bar + legend showing how the whole archive (all
 * 17,699 strips) splits by shared verdict:
 *   green  strips with more Hahas   (haha > no)
 *   orange strips with more Nos     (no  > haha)
 *   grey   strips with no votes yet (haha = 0 and no = 0)
 *   red    strips the community has PRUNED (gone for good, whatever their
 *          tallies were - red is reserved for pruning site-wide)
 *   note   strips with an even split (haha = no > 0) are listed separately in
 *          the legend so green + orange + grey + red + tied = the total.
 *
 * Data comes from GET /stats on the shared Worker (a 1-row read of the
 * vote_breakdown counter row that D1 triggers maintain on every vote).
 * The Worker URL lives in exactly one place - voting-client.js exposes it
 * as BurpSync.api - so this module never hardcodes it and pages that carry
 * the bar must load voting-client.js first (the generators/patch scripts
 * guarantee the order).
 *
 * Real-time behaviour:
 *   - server-confirmed "Does it burp?" votes (burp:voted, which now carries
 *     the date + fresh counts) move exactly one strip between buckets
 *     immediately (optimistic, exact for this browser's own vote), then
 *     re-sync from the server a beat later to absorb everyone else's votes;
 *   - confirmed matchup votes (burpsync:duel-voted) and drained offline
 *     queues (burpsync:synced) trigger a re-sync;
 *   - passive refreshes (visibility/focus/5-min timer) are throttled so a
 *     busy page never turns /stats into a polling loop.
 * Offline-queued votes do NOT move the bar: the server hasn't counted them
 * yet, and the bar always shows server truth. burpsync:synced catches up.
 *
 * Dependency-free vanilla JS, ES5 style, styled by injected CSS so no page
 * needs per-page styles; dark mode rules ride along in the same sheet.
 */
(function () {
  "use strict";

  if (window.__voteBreakdownLoaded) return;
  window.__voteBreakdownLoaded = true;

  var CONTAINER_ID = "vote-breakdown";
  var MIN_FETCH_MS = 4000;        // passive refreshes: at most one per 4s
  var VISIBILITY_MIN_MS = 60000; // tab refocus: at most one per minute
  var PERIODIC_MS = 5 * 60 * 1000; // gentle catch-up while the tab is open
  var VOTE_DEBOUNCE_MS = 250;    // coalesce bursts of confirmed votes

  var state = null;       // {total, haha_wins, no_wins, unvoted, tied, pruned}
  var lastFetch = 0;      // ts of last network fetch (throttle bookkeeping)
  var inFlight = false;   // one /stats request at a time
  var refreshQueued = false;
  var failed = false;     // last fetch failed: keep the message, allow retry

  // ------------------------------------------------------------- helpers

  // The single classification rule, shared by the server triggers and the
  // client-side optimistic delta so both can never disagree:
  //   "haha" more Hahas | "no" more Nos | "none" zero votes | "tied" even
  function classify(haha, no) {
    if (!haha && !no) return "none";
    if (haha > no) return "haha";
    if (no > haha) return "no";
    return "tied";
  }

  function fmt(n) {
    try { return (n || 0).toLocaleString("en-US"); } catch (e) { return String(n || 0); }
  }

  function pct(n, total) {
    if (!total) return "0.0";
    return (100 * (n || 0) / total).toFixed(1);
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // ------------------------------------------------------------- styling
  // Injected once (same pattern as the widget CSS in voting-client.js) so
  // every page carries zero per-page styles. Dark-mode rules use the same
  // `html.dark` hook theme.js flips.
  var CSS = [
    ".vote-breakdown{max-width:760px;margin:1rem auto 0;}",
    ".vote-breakdown .vb-bar{display:flex;height:10px;border-radius:6px;overflow:hidden;border:1px solid #d0d7de;background:#eef1f4;}",
    ".vote-breakdown .vb-seg{display:block;height:100%;min-width:0;}",
    ".vote-breakdown .vb-haha{background:#1a7f37;}",
    ".vote-breakdown .vb-no{background:#d97706;}",
    ".vote-breakdown .vb-pruned{background:#b00;}",
    ".vote-breakdown .vb-pruned-count{color:#d32f2f;font-weight:700;}",
    ".vote-breakdown .vb-pruned-count a{color:inherit;}",
    "html.dark .vote-breakdown .vb-pruned-count{color:#ff6b6b;}",
    ".vote-breakdown .vb-none{background:#d0d7de;}",
    ".vote-breakdown .vb-legend{margin:.45rem 0 0;font-size:.78rem;line-height:1.6;color:#57606a;text-align:center;}",
    ".vote-breakdown .vb-dot{display:inline-block;width:.62em;height:.62em;border-radius:2px;margin-right:.28em;vertical-align:baseline;}",
    ".vote-breakdown .vb-off{opacity:.75;}",
    "html.dark .vote-breakdown .vb-bar{border-color:#3a3f4a;background:#262b34;}",
    "html.dark .vote-breakdown .vb-none{background:#4b5563;}",
    "html.dark .vote-breakdown .vb-legend{color:#9aa1ad;}",
  ].join("");

  function injectCss() {
    if (document.getElementById && document.getElementById("vote-breakdown-css")) return;
    var host = document.head || document.documentElement;
    if (!host || !host.appendChild || !document.createElement) return; // non-browser embed (tests)
    var st = document.createElement("style");
    st.id = "vote-breakdown-css";
    st.textContent = CSS;
    host.appendChild(st);
  }

  // ------------------------------------------------------------- rendering

  function container() {
    return document.getElementById ? document.getElementById(CONTAINER_ID) : null;
  }

  function renderOff(msg) {
    var c = container();
    if (c) c.innerHTML = '<p class="vb-legend vb-off">' + msg + "</p>";
  }

  // Bar segments in fixed order; widths are exact percentages of the total so
  // a 0-count segment simply renders 0 wide (the legend still states it).
  function render() {
    var c = container();
    if (!c || !state) return;
    var t = state.total || 0;
    if (!t) { renderOff("no strips counted yet."); return; }
    var segs = [
      ["vb-haha", state.haha_wins],
      ["vb-no", state.no_wins],
      ["vb-none", state.unvoted],
      ["vb-pruned", state.pruned],
    ];
    var bar = '<div class="vb-bar" aria-hidden="true">';
    for (var i = 0; i < segs.length; i++) {
      bar += '<span class="vb-seg ' + segs[i][0] + '" style="width:' + pct(segs[i][1], t) + '%"></span>';
    }
    bar += "</div>";
    var legend =
      '<p class="vb-legend">' +
      '<span class="vb-dot vb-haha"></span>More Hahas <strong>' + fmt(state.haha_wins) + "</strong> (" + pct(state.haha_wins, t) + "%)" +
      ' &middot; <span class="vb-dot vb-no"></span>More Nos <strong>' + fmt(state.no_wins) + "</strong> (" + pct(state.no_wins, t) + "%)" +
      ' &middot; <span class="vb-dot vb-none"></span>Unvoted <strong>' + fmt(state.unvoted) + "</strong> (" + pct(state.unvoted, t) + "%)" +
      ' &middot; <span class="vb-pruned-count"><span class="vb-dot vb-pruned"></span>' +
      '<a href="' + esc(experimentUrl()) + '" title="Strips the community voted out - permanently deleted">Pruned</a> <strong>' +
      fmt(state.pruned) + "</strong> (" + pct(state.pruned, t) + "%)</span>" +
      " &middot; " + fmt(t) + " strips";
    if (state.tied) {
      legend +=
        ' &middot; <span class="vb-tie" title="strips with an even Haha/No split - not shown as a bar segment">' +
        fmt(state.tied) + " tied</span>";
    }
    legend += "</p>";
    c.innerHTML = bar + legend;
  }

  // ------------------------------------------------------------- fetching

  function normalize(d) {
    if (!d || !d.ok || !d.breakdown) return null;
    var b = d.breakdown;
    return {
      total: b.total || 0,
      haha_wins: b.haha_wins || 0,
      no_wins: b.no_wins || 0,
      unvoted: b.unvoted || 0,
      tied: b.tied || 0,
      pruned: b.pruned || 0,
    };
  }

  // One /stats round trip. `force` skips the passive throttle (used right
  // after confirmed votes); in-flight dedupe + a queued re-run guarantee that
  // a vote landing mid-request still gets a fresher answer afterwards.
  function fetchStats(force) {
    var api = window.BurpSync && window.BurpSync.api;
    if (!api) { renderOff("vote stats unavailable right now."); return; }
    var now = Date.now();
    if (!force && now - lastFetch < MIN_FETCH_MS) return;
    if (inFlight) { refreshQueued = true; return; }
    inFlight = true;
    lastFetch = now;
    fetch(api + "/stats", { headers: { accept: "application/json" } })
      .then(function (res) { return res.json().catch(function () { return {}; }); })
      .then(function (d) {
        var s = normalize(d);
        inFlight = false;
        if (!s) { keepOrNote(); return; }
        failed = false;
        state = s;
        render();
        if (refreshQueued) { refreshQueued = false; fetchStats(true); }
      })
      .catch(function () {
        inFlight = false;
        keepOrNote();
        if (refreshQueued) { refreshQueued = false; fetchStats(true); }
      });
  }

  // A failed/malformed refresh must not throw away numbers we already have:
  // keep the last known good breakdown on screen (stale beats blank), and only
  // fall back to the muted note when no successful fetch ever landed.
  function keepOrNote() {
    failed = true;
    if (state) render();
    else renderOff("vote stats unavailable right now.");
  }

  // classify() bucket names -> vote_breakdown column names.
  // "none" is classify()'s name for zero-vote strips; the column is unvoted.
  var STATE_KEY = { haha: "haha_wins", no: "no_wins", none: "unvoted", unvoted: "unvoted", tied: "tied", pruned: "pruned" };

  function experimentUrl() {
    return (window.BurpSync && window.BurpSync.experimentUrl) || "how-it-works.html";
  }

  // Debounced, forced re-sync: used after any vote the server accepted.
  var resyncTimer = null;
  function resync() {
    if (resyncTimer) clearTimeout(resyncTimer);
    resyncTimer = setTimeout(function () { resyncTimer = null; fetchStats(true); }, VOTE_DEBOUNCE_MS);
  }

  // ------------------------------------------------------------- real-time hooks

  // Server-confirmed "Does it burp?" vote: the detail carries the strip date,
  // the fresh shared counts and the choice. Move this strip between buckets
  // immediately (exact for this browser's own vote) and re-sync a beat later
  // for everyone else's. Duplicates change nothing server-side: re-sync only.
  function onBurpVoted(ev) {
    var d = (ev && ev.detail) || {};
    if (state && !d.duplicate && d.haha !== null && d.haha !== undefined && d.no !== null && d.no !== undefined) {
      var oldH = d.haha - (d.choice === "haha" ? 1 : 0);
      var oldN = d.no - (d.choice === "no" ? 1 : 0);
      var from = classify(oldH, oldN);
      // A vote that pruned the strip moves it to the red bucket.
      var to = d.status === "pruned" ? "pruned" : classify(d.haha, d.no);
      if (from !== to) {
        var fk = STATE_KEY[from], tk = STATE_KEY[to];
        state[fk] = Math.max(0, (state[fk] || 0) - 1);
        state[tk] = (state[tk] || 0) + 1;
        render();
      }
    }
    resync();
  }

  // Confirmed matchup vote (Elo move, no tally change) or a drained offline
  // queue: server truth may have moved for other visitors - re-sync.
  function onSynced() { resync(); }

  // ------------------------------------------------------------- boot

  function boot() {
    var c = container();
    if (!c) return; // page without the footer slot: stay silent
    injectCss();
    window.addEventListener("burp:voted", onBurpVoted);
    window.addEventListener("burpsync:duel-voted", onSynced);
    window.addEventListener("burpsync:synced", onSynced);
    window.addEventListener("burp:pruned", onSynced);
    document.addEventListener("visibilitychange", function () {
      if (document.visibilityState === "visible" && Date.now() - lastFetch >= VISIBILITY_MIN_MS) fetchStats(false);
    });
    window.addEventListener("focus", function () {
      if (Date.now() - lastFetch >= VISIBILITY_MIN_MS) fetchStats(false);
    });
    setInterval(function () {
      if (document.visibilityState === "visible") fetchStats(false);
    }, PERIODIC_MS);
    fetchStats(false);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
