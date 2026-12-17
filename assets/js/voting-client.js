/**
 * voting-client.js — syncs local "Does it Burp?" / "Burp vs. Burp" votes to
 * the shared Cloudflare Worker backend. Dependency-free vanilla JS.
 *
 * Design:
 *   - The pages keep voting locally first (optimistic UI): votes are already
 *     written to localStorage (doesItBurp.v1 / burpVsBurp.v2) by page code.
 *   - This module wraps localStorage.setItem, watches those two keys, diffs
 *     the change, and queues each NEW vote in `burpSync.pending` for async
 *     sync. No page logic changes were needed beyond this <script> tag.
 *   - The month tally is prefetched once per visit, at DOMContentLoaded
 *     instead of window load: it is the same request the page's sharedSync
 *     makes anyway, just started earlier and shared, so shared counts appear
 *     without a late jump. Vote submissions, the one-time migration, and
 *     queue flushes remain the only network writes.
 *   - On DAILY_QUOTA_REACHED / RATE_LIMITED / offline, votes stay queued in
 *     localStorage and retry on a timer + when the connection returns, with
 *     a clear status banner explaining what happened and when the global
 *     quota resets (00:00 UTC, shown in the visitor's local time).
 *   - One-time silent migration of existing burpVsBurp.v2 duel bouts to the
 *     server (deduplicated server-side by anon id).
 */
(function () {
  "use strict";

  var API = "https://burp-votes.yourmasterskell.workers.dev";
  // Site root, derived from this script's own URL (".../assets/js/voting-client.js")
  // so links work from archive/, archive/YYYY/ and the review page alike.
  var SITE_ROOT = (function () {
    try {
      var src = (document.currentScript && document.currentScript.src) || "";
      var i = src.indexOf("assets/js/voting-client.js");
      return i > -1 ? src.slice(0, i) : "";
    } catch (e) { return ""; }
  })();
  var EXPERIMENT_URL = SITE_ROOT + "archive/how-it-works.html";
  var KEY_EXPERIMENT_SEEN = "burpSync.experimentSeen.v1";
  var KEY_PENDING = "burpSync.pending";
  var KEY_ANON = "burpSync.anon";
  var KEY_MIGRATED = "burpSync.migrated";
  var KEY_DOESITBURP = "doesItBurp.v1";
  var KEY_BVB = "burpVsBurp.v2";
  var KEY_BVB_V1 = "burpVsBurp.v1";
  var QUEUE_CAP = 500;
  var RETRY_MS = 5 * 60 * 1000; // every 5 min while items are pending
  var FLUSH_BATCH = 25; // max sync calls per flush pass

  if (!window.localStorage || API.indexOf("__API_BASE__") !== -1) return; // not configured

  // ------------------------------------------------------------ helpers

  function readJSON(key, fallback) {
    try {
      var v = JSON.parse(localStorage.getItem(key));
      return v === null || v === undefined ? fallback : v;
    } catch (e) {
      return fallback;
    }
  }

  function writeJSON(key, val) {
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch (e) {}
  }

  function anonId() {
    var id = null;
    try { id = localStorage.getItem(KEY_ANON); } catch (e) {}
    if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
      var bytes = new Uint8Array(12);
      (window.crypto || msCrypto).getRandomValues(bytes);
      id = Array.prototype.map.call(bytes, function (b) {
        return ("0" + b.toString(16)).slice(-2);
      }).join("");
      try { localStorage.setItem(KEY_ANON, id); } catch (e) {}
    }
    return id;
  }

  function honeypotValue() {
    var el = document.getElementById("burp-hp") || document.querySelector('input[name="website"]');
    return el && el.value ? el.value : "";
  }

  // ------------------------------------------------------------ banner

  var bannerEl = null;

  function ensureBanner() {
    if (bannerEl) return bannerEl;
    bannerEl = document.createElement("div");
    bannerEl.id = "burp-sync-banner";
    bannerEl.setAttribute("role", "status");
    bannerEl.style.cssText =
      "position:fixed;left:50%;bottom:1rem;transform:translateX(-50%);max-width:min(92vw,560px);" +
      "z-index:9999;background:#1f232b;color:#e6e6e6;border:1px solid #3a3f4a;border-left:4px solid #e0a500;" +
      "border-radius:8px;padding:0.7rem 2.2rem 0.7rem 1rem;font:14px/1.45 Georgia,serif;" +
      "box-shadow:0 4px 14px rgba(0,0,0,.35);display:none;";
    var close = document.createElement("button");
    close.textContent = "\u00d7";
    close.setAttribute("aria-label", "Dismiss");
    close.style.cssText =
      "position:absolute;top:0.3rem;right:0.5rem;background:none;border:none;color:#9aa1ad;" +
      "font-size:1.2rem;cursor:pointer;line-height:1;";
    close.onclick = function () { bannerEl.style.display = "none"; };
    bannerEl.appendChild(close);
    var msg = document.createElement("span");
    msg.id = "burp-sync-banner-msg";
    bannerEl.appendChild(msg);
    document.body.appendChild(bannerEl);
    return bannerEl;
  }

  function nextUtcMidnightLocal() {
    var now = new Date();
    var next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0));
    return next.toLocaleString();
  }

  function showBanner(html) {
    var b = ensureBanner();
    b.querySelector("#burp-sync-banner-msg").innerHTML = html;
    b.style.display = "block";
    raiseToast();
  }

  function hideBanner() {
    if (bannerEl) bannerEl.style.display = "none";
    lowerToast();
  }

  // The page's inline toast (#burp-toast) also lives at the bottom of the
  // viewport; never let the banner sit on top of it.
  function raiseToast() { var t = document.getElementById("burp-toast"); if (t) t.style.bottom = "76px"; }
  function lowerToast() { var t = document.getElementById("burp-toast"); if (t) t.style.bottom = "18px"; }

  // ------------------------------------------------------------ queue

  function queue(item) {
    var q = readJSON(KEY_PENDING, []);
    if (!Array.isArray(q)) q = [];
    // ts doubles as the queue-item id: must be unique even when two votes
    // land in the same millisecond, or dropping one success could drop both.
    q.push({ t: item.kind, p: item, ts: Date.now() + "-" + (queueSeq++) });
    if (q.length > QUEUE_CAP) q.splice(0, q.length - QUEUE_CAP);
    writeJSON(KEY_PENDING, q);
  }

  function pending() {
    var q = readJSON(KEY_PENDING, []);
    return Array.isArray(q) ? q : [];
  }

  function post(path, body) {
    body.website = honeypotValue(); // hidden honeypot; server ignores filled ones
    body.anon_id = anonId(); // server-side one-vote-per-strip dedup identity
    return fetch(API + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        return { status: res.status, data: data };
      });
    });
  }

  var flushing = false;
  var flushTimer = null;
  var queueSeq = 0;

  // Debounced "sync now" kick. Votes that land after boot used to sit in the
  // queue until the 5-minute retry sweep, a reload, or the online event —
  // while the page's toast already promised "syncing to the shared tally…".
  // A burst of clicks coalesces into a single flush pass.
  function scheduleFlush(ms) {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(function () { flushTimer = null; flush(); }, ms || 350);
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // Lock a strip's buttons after the server says it already has this vote,
  // so the visitor can't click into a dedup loop.
  function lockStrip(date, why) {
    var el = document.querySelector('.burp[data-id="' + date + '"]');
    if (!el || !el.querySelector) return;
    var ha = el.querySelector(".ha"), no = el.querySelector(".no");
    if (ha) { ha.disabled = true; ha.style.opacity = "0.55"; ha.title = why || ""; }
    if (no) { no.disabled = true; no.style.opacity = "0.55"; no.title = why || ""; }
  }

  function flush() {
    if (flushing) return;
    var q = pending();
    if (!q.length) { hideBanner(); return; }
    flushing = true;
    var batch = q.slice(0, FLUSH_BATCH);
    var chain = Promise.resolve();
    var stopped = false;
    var sawDuplicate = false;

    batch.forEach(function (entry) {
      chain = chain.then(function () {
        if (stopped) return;
        var req;
        if (entry.t === "burp") {
          req = post("/vote", { strip_id: entry.p.date, choice: entry.p.choice });
        } else if (entry.p.duel_token) {
          // server-issued bout (v3+): vote with ids + signed duel_token
          req = post("/duel", {
            winner_id: entry.p.winner_id, winner_date: entry.p.winner,
            loser_id: entry.p.loser_id, loser_date: entry.p.loser,
            duel_token: entry.p.duel_token,
          });
        } else {
          // legacy local bout from the v2 era: no server-issued token exists,
          // so the Worker will answer INVALID_DUEL_TOKEN and we drop it below
          req = post("/duel", { winner_date: entry.p.winner, loser_date: entry.p.loser });
        }
        return req.then(function (r) {
          if (r.status === 200) {
            // drop this item from the queue
            var cur = pending();
            writeJSON(KEY_PENDING, cur.filter(function (x) { return x.ts !== entry.ts; }));
            if (entry.p.kind === "burp" && r.data && r.data.duplicate) {
              // The server already has this vote (same anon id, or same
              // connection within 24h). Never swallow it silently: the page
              // showed "Counted" optimistically, so answer with the server's
              // own words, lock the strip against a re-vote loop, and let
              // refreshServerTallies() put the real shared numbers back.
              sawDuplicate = true;
              showBanner("\u2139\ufe0f " + escapeHtml(r.data.message || "You already voted for this strip."));
              lockStrip(entry.p.date, r.data.message);
              try { window.dispatchEvent(new CustomEvent("burpsync:duplicate", { detail: { date: entry.p.date } })); } catch (e) {}
            }
          } else if (r.status === 410 || (r.data && r.data.code === "PRUNED")) {
            // The community pruned this strip before the queued vote landed:
            // nothing to retry, ever. Drop it and take the strip off the page.
            var curP = pending();
            writeJSON(KEY_PENDING, curP.filter(function (x) { return x.ts !== entry.ts; }));
            if (entry.p && entry.p.date) markPruned(entry.p.date);
          } else if (r.status === 429 || r.status === 503 || (r.data && r.data.code)) {
            stopped = true;
            if (r.data && r.data.code === "RATE_LIMITED") {
              showBanner("\u23f3 <b>Slow down!</b> Too many votes from your connection &mdash; try again in a minute. Your votes are saved in this browser and will sync automatically.");
            } else if (r.data && r.data.code === "DAILY_QUOTA_REACHED") {
              showBanner(
                "\ud83d\udedf <b>Global vote limit reached for today.</b> The shared tally resets at 00:00 UTC (" +
                nextUtcMidnightLocal() + " your time). Your votes are saved in this browser and will sync automatically once the quota resets."
              );
            } else if (r.data && (r.data.code === "BAD_REQUEST" || r.data.code === "INVALID_DUEL_TOKEN")) {
              // malformed/unknown item, or a legacy bout with no signed token:
              // drop it, don't retry forever
              var cur2 = pending();
              writeJSON(KEY_PENDING, cur2.filter(function (x) { return x.ts !== entry.ts; }));
            } else {
              stopped = true;
              // Unexpected status/code: surface it instead of failing silently.
              showBanner(
                "\u26a0\ufe0f <b>Your vote could not be synced (" + (r.status || "error") + ").</b> " +
                "It is saved in this browser and will be retried automatically."
              );
            }
          }
        });
      });
    });

    // .catch is load-bearing: when the Worker is unreachable fetch() rejects,
    // and without this the rejection would be unhandled (console error) and
    // `flushing` would stay true forever, bricking retries until reload.
    // The queue stays in localStorage; the retry timer / online event re-runs.
    chain.then(function () {
      flushing = false;
      if (!pending().length) {
        // Queue drained: every vote reached the server. Unless the visitor
        // just got a duplicate notice (keep that banner up), clear the error
        // banner, then refresh the visible tallies from server truth so they
        // see shared numbers — including anyone else's votes — not just this
        // browser's optimism.
        if (!sawDuplicate) hideBanner();
        refreshServerTallies();
        try { window.dispatchEvent(new CustomEvent("burpsync:synced")); } catch (e) {}
      } else if (!stopped) {
        // items queued while this pass was in flight: sync them right away
        scheduleFlush(500);
      }
    }).catch(function () {
      flushing = false; // offline / network error: keep queue, retry later
      // Never fail silently: tell the visitor the sync couldn't reach the
      // service; the queue stays in localStorage and the retry timer/online
      // event will flush it once the connection is back.
      if (pending().length) {
        showBanner(
          "\ud83d\udce1 <b>Can't reach the voting service right now.</b> Your votes are " +
          "saved in this browser and will sync automatically once the connection is back."
        );
      }
    });
  }

  // ------------------------------------------------- localStorage watcher

  var snapshots = {};

  function snapshot() {
    snapshots.burp = readJSON(KEY_DOESITBURP, {});
    var s2 = readJSON(KEY_BVB, null);
    snapshots.bvbHistLen = s2 && Array.isArray(s2.hist) ? s2.hist.length : -1;
    snapshots.bvbLast = s2 && Array.isArray(s2.hist) && s2.hist.length
      ? s2.hist[s2.hist.length - 1]
      : null;
  }

  function check() {
    // "Does it Burp?": {date:[haha,no]} - queue every increment since last look.
    var queued = false;
    var now = readJSON(KEY_DOESITBURP, {});
    var was = snapshots.burp || {};
    Object.keys(now).forEach(function (date) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;
      var n = now[date] || [0, 0];
      var o = was[date] || [0, 0];
      var dh = (n[0] || 0) - (o[0] || 0);
      var dn = (n[1] || 0) - (o[1] || 0);
      for (var i = 0; i < dh; i++) { queue({ kind: "burp", date: date, choice: "haha" }); queued = true; }
      for (var j = 0; j < dn; j++) { queue({ kind: "burp", date: date, choice: "no" }); queued = true; }
    });

    // Burp vs. Burp: a NEW bout appends exactly one hist entry.
    var s2 = readJSON(KEY_BVB, null);
    if (s2 && Array.isArray(s2.hist)) {
      var len = s2.hist.length;
      var last = len ? s2.hist[len - 1] : null;
      if (snapshots.bvbHistLen === len - 1 && last) {
        queue({ kind: "duel", winner: last.w, loser: last.l });
        queued = true;
      }
      // any other change (undo, import, reset) is not a new vote: ignore it.
    }
    snapshot();
    if (queued) scheduleFlush();
  }

  var origSetItem = Storage.prototype.setItem;
  Storage.prototype.setItem = function (key) {
    var r = origSetItem.apply(this, arguments);
    if (this === localStorage && (key === KEY_DOESITBURP || key === KEY_BVB || key === KEY_BVB_V1)) {
      setTimeout(check, 0);
    }
    return r;
  };

  // ------------------------------------------------- one-time migration

  function migrateOnce() {
    if (readJSON(KEY_MIGRATED, 0) === 1) return;
    var s = readJSON(KEY_BVB, null);
    if (!s || !Array.isArray(s.hist) || !s.hist.length) return; // nothing to migrate yet
    var items = s.hist.map(function (h) {
      return { kind: "duel", winner: h.w, loser: h.l };
    }).slice(-1000); // hist is capped at 500 anyway

    var chain = Promise.resolve();
    for (var i = 0; i < items.length; i += 200) {
      (function (chunk) {
        chain = chain.then(function () {
          return post("/migrate", { anon_id: anonId(), items: chunk }).then(function (r) {
            if (r.status !== 200 || !r.data || r.data.ok !== true) throw new Error("migrate failed");
          });
        });
      })(items.slice(i, i + 200));
    }
    chain.then(function () {
      writeJSON(KEY_MIGRATED, 1);
    }).catch(function () {
      // retry on next page load; queue nothing (migration is idempotent)
    });
  }

  // ------------------------------------------------- shared-tally reads

  function currentYM() {
    var loc = (window.location && window.location.pathname) || "";
    var m = loc.match(/(\d{4})-(\d{2})\.html$/);
    return m ? m[1] + "-" + m[2] : null;
  }

  var monthCache = {};
  var MONTH_CACHE_MS = 20000;

  function monthFetch(ym) {
    return fetch(API + "/month/" + encodeURIComponent(ym), { headers: { accept: "application/json" } })
      .then(function (res) { return res.json().catch(function () { return {}; }); });
  }

  function monthCached(ym) {
    var now = Date.now(), c = monthCache[ym];
    if (c && now - c.at < MONTH_CACHE_MS) return c.promise;
    var p = monthFetch(ym);
    monthCache[ym] = { at: now, promise: p };
    return p;
  }

  // Start the month fetch at DOMContentLoaded. The page's inline sharedSync
  // runs at window load (after every image) and calls BurpSync.month — with
  // this warm-up it resolves from the in-flight promise instead of a cold
  // request, so shared counts appear as early as the network allows. The
  // noop catch keeps an offline warm-up from logging an unhandled rejection;
  // the page attaches its own handler when sharedSync runs.
  function warmMonthCache() {
    var ym = currentYM();
    if (ym) monthCached(ym).catch(function () {});
  }

  // Re-render the month page's tallies from server truth after a sync pass
  // drains the queue. Uses the shared widget painter so every surface shows
  // the identical wording; the "you voted" suffix is preserved from this
  // browser's voted map so the visitor keeps their confirmed state.
  // Bypasses the cache on purpose.
  function refreshServerTallies() {
    var ym = currentYM();
    if (!ym || !document.querySelector(".burp-tally")) return;
    monthFetch(ym).then(function (d) {
      if (!d || !d.ok || !d.strips) return;
      monthCache[ym] = { at: Date.now(), promise: Promise.resolve(d) };
      var vm = votedMap();
      d.strips.forEach(function (s) {
        if (s.status === "pruned") { markPruned(s.date); return; }
        fillR2Image(s);
        var el = document.querySelector('.burp[data-id="' + s.date + '"]');
        if (!el) return;
        paintBurp(el, s.haha || 0, s.no || 0, myChoiceOf(vm[s.date]));
      });
    }).catch(function () {});
  }

  // ------------------------------------------------- shared "Does it burp?" widget
  // One canonical implementation for every page that shows the widget (month
  // archives and the burp.html bout cards): identical markup contract
  // (.burp[data-id] > .burp-q + .ha + .no + .burp-tally), identical styling
  // (injected below, so generators carry no per-page CSS for it), identical
  // state handling and a server-first vote flow. A click updates the tally
  // from the server's answer immediately, and pages refresh their boards on
  // the "burp:voted" event.
  var KEY_VOTED = "doesItBurp.voted.v1";
  // Dates voted through THIS page session. The month snapshot fetch can
  // resolve after a vote's server reply has already painted fresher counts;
  // repainting those widgets from the stale snapshot would visually undo the
  // vote, so the month repaint skips any date voted this session.
  var sessionVoted = {};

  var WIDGET_CSS = [
    ".burp{display:flex;flex-wrap:wrap;align-items:center;gap:.45rem;margin-top:.55rem;font-size:.95rem;}",
    ".burp>.burp-q{font-style:italic;}",
    ".burp .ha,.burp .no{border:none;border-radius:5px;padding:.3rem .8rem;cursor:pointer;color:#fff;font:inherit;}",
    ".burp .ha{background:#1a7f37;}",
    // No is orange: red is reserved for "pruned" across the site.
    ".burp .no{background:#d97706;}",
    ".strip.burp-pruned{opacity:.9;}",
    ".burp-r2-note{margin:.4rem 0;font-style:italic;opacity:.75;}",
    ".strip.burp-pruned .burp-pruned-note{margin:.6rem 0;padding:1.1rem 1rem;border:2px dashed #b00;border-radius:8px;color:#b00;font-weight:600;text-align:center;}",
    ".strip.burp-pruned .burp-pruned-note small{display:block;margin-top:.3rem;font-weight:400;opacity:.8;}",
    ".strip.burp-pruned .burp-pruned-note a{color:inherit;}",
    "#burp-experiment{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:9998;max-width:min(560px,calc(100% - 24px));" +
      "background:#fff;color:#24292f;border:2px solid #b00;border-radius:10px;padding:.75rem 2.2rem .75rem .9rem;font-size:.9rem;line-height:1.45;box-shadow:0 6px 24px rgba(0,0,0,.18);}",
    "#burp-experiment a{color:#b00;font-weight:600;}",
    "#burp-experiment button{position:absolute;top:.35rem;right:.45rem;border:none;background:none;font-size:1.2rem;cursor:pointer;color:inherit;}",
    "html.dark #burp-experiment{background:#1f2328;color:#e6edf3;}",
    ".burp .ha:disabled,.burp .no:disabled{opacity:.55;cursor:default;}",
    ".burp .burp-tally{color:inherit;opacity:.85;}",
  ].join("");

  function injectWidgetCss() {
    if (!document.getElementById || document.getElementById("burp-widget-css")) return;
    var host = document.head || document.documentElement;
    if (!host || !host.appendChild || !document.createElement) return; // non-browser embed (tests)
    var st = document.createElement("style");
    st.id = "burp-widget-css";
    st.textContent = WIDGET_CSS;
    host.appendChild(st);
  }

  function votedMap() { return readJSON(KEY_VOTED, {}) || {}; }

  // The voted map stores "haha"/"no" for this browser's own pick and
  // "server" when the Worker already holds a vote we didn't record.
  function myChoiceOf(v) { return v === "haha" || v === "no" ? v : null; }

  // The Worker's stripView names the counters haha/no; older builds (and the
  // queue-era local payloads) used burp_haha/burp_no. Accept either producer
  // so a counted vote never repaints as "no votes yet".
  function countsOf(st) {
    st = st || {};
    var haha = st.burp_haha !== undefined ? st.burp_haha : st.haha;
    var no = st.burp_no !== undefined ? st.burp_no : st.no;
    return {
      haha: haha === undefined || haha === null ? null : (haha || 0),
      no: no === undefined || no === null ? null : (no || 0),
    };
  }

  function fetchStripCounts(date) {
    return fetch(API + "/votes/" + encodeURIComponent(date), { headers: { accept: "application/json" } })
      .then(function (res) { return res.json().catch(function () { return {}; }); })
      .then(function (vd) { return countsOf(vd && vd.strip); });
  }

  // Canonical wording: labelled counts. A bare "X \u2717 Y" pair was too
  // ambiguous (readable as multiplication or as a score against the strip),
  // so every surface names the two rating options explicitly.
  function tallyText(haha, no, myChoice) {
    var h = haha || 0, n = no || 0;
    if (!h && !n) return "no votes yet - cast the first vote!";
    var s = "Haha " + h + " \u00B7 No " + n;
    if (myChoice === "haha") s += " \u00B7 you voted Haha";
    else if (myChoice === "no") s += " \u00B7 you voted No";
    return s;
  }

  // Paint one widget element: tally text + locked/highlighted buttons.
  // `note` locks the buttons with an explanation when the server holds a
  // vote this browser never recorded (choice unknown to us).
  function paintBurp(el, haha, no, myChoice, note) {
    if (!el || !el.querySelector) return;
    var sp = el.querySelector(".burp-tally");
    // null counts mean "unknown": keep whatever the visitor last saw rather
    // than clobbering a real tally with the empty state.
    if (sp && (haha !== null || no !== null)) sp.textContent = tallyText(haha, no, myChoice);
    if (haha !== null) el.setAttribute("data-haha", haha);
    if (no !== null) el.setAttribute("data-no", no);
    el.setAttribute("data-rated", myChoice || note ? "1" : "0");
    var ha = el.querySelector(".ha"), nb = el.querySelector(".no");
    // Own known choice: the picked button is locked, the other one switches
    // the vote. Unknown server-held vote (`note`): both locked.
    [ha, nb].forEach(function (b) {
      if (!b) return;
      var picked = myChoice === "haha" ? b === ha : myChoice === "no" ? b === nb : false;
      var locked = !!note || picked;
      b.disabled = locked;
      b.style.opacity = locked ? "0.55" : "";
      b.title = note || (picked ? "Your vote" : myChoice ? "Change your vote to " + (b === ha ? "Haha" : "No") : "");
      b.style.boxShadow = picked ? "inset 0 0 0 2px rgba(255,255,255,.85)" : "";
    });
  }

  // ------------------------------------------------- community pruning (client side)
  // The server decides; the page only reflects it. A pruned strip's image is
  // removed from the DOM (not just hidden) and replaced by a short note, so
  // the month page shows the archive shrinking as the community votes.
  function markPruned(date, justNow) {
    if (!document.getElementById || !/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return;
    var box = document.getElementById(date);
    if (!box || box.getAttribute("data-pruned") === "1") return;
    box.setAttribute("data-pruned", "1");
    if (box.classList) box.classList.add("burp-pruned");
    var imgs = box.querySelectorAll ? box.querySelectorAll("img") : [];
    Array.prototype.forEach.call(imgs, function (im) { if (im.parentNode) im.parentNode.removeChild(im); });
    var widget = box.querySelector ? box.querySelector(".burp") : null;
    if (widget && widget.parentNode) widget.parentNode.removeChild(widget);
    var note = document.createElement("div");
    note.className = "burp-pruned-note";
    note.innerHTML = (justNow ? "\ud83d\uddd1\ufe0f Your vote just pruned this strip." : "\ud83d\uddd1\ufe0f Pruned by the community.") +
      "<small>" + escapeHtml(date) + " is gone for good. <a href=\"" + EXPERIMENT_URL + "\">How pruning works</a></small>";
    box.appendChild(note);
  }

  // Month pages built after the R2 move carry <img data-r2="DATE"> with no
  // src: the address comes only from the Worker's /month reply, which gives
  // none for a pruned strip. Strips still in the repo keep their static src.
  function fillR2Image(s) {
    if (!s || !s.image || !document.querySelector) return;
    var img = document.querySelector('img[data-r2="' + s.date + '"]');
    if (img && !img.getAttribute("src")) img.setAttribute("src", s.image);
  }

  function r2Unavailable() {
    if (!document.querySelectorAll) return;
    Array.prototype.forEach.call(document.querySelectorAll("img[data-r2]:not([src])"), function (img) {
      if (img.getAttribute("data-r2-note")) return;
      img.setAttribute("data-r2-note", "1");
      var n = document.createElement("p");
      n.className = "burp-r2-note";
      n.textContent = "Image unavailable right now - the voting service could not be reached.";
      if (img.parentNode) img.parentNode.insertBefore(n, img.nextSibling);
    });
  }

  // First visit: tell people the archive is a shrinking experiment before
  // they start voting. Dismissal is remembered in this browser.
  function showExperimentNotice() {
    if (readJSON(KEY_EXPERIMENT_SEEN, false)) return;
    if (!document.body || !document.createElement || !document.body.appendChild || document.getElementById("burp-experiment")) return;
    var path = (typeof location !== "undefined" && location && location.pathname) || "";
    if (/how-it-works\.html$/.test(path)) { writeJSON(KEY_EXPERIMENT_SEEN, true); return; }
    var el = document.createElement("div");
    el.id = "burp-experiment";
    el.setAttribute("role", "status");
    el.innerHTML =
      "<b>\ud83e\uddea This archive is shrinking on purpose.</b> Every strip is on trial: your Haha/No votes decide " +
      "whether it stays or gets <b style=\"color:#b00\">pruned</b> for good. " +
      "<a href=\"" + EXPERIMENT_URL + "\">How the experiment works</a>";
    var x = document.createElement("button");
    x.setAttribute("aria-label", "Dismiss");
    x.textContent = "\u00d7";
    x.onclick = function () { writeJSON(KEY_EXPERIMENT_SEEN, true); if (el.parentNode) el.parentNode.removeChild(el); };
    el.appendChild(x);
    document.body.appendChild(el);
  }

  function emit(name, detail) {
    try { window.dispatchEvent(new CustomEvent(name, { detail: detail })); } catch (e) {}
  }

  // Server-first vote for one strip. Resolves with
  // {ok, duplicate, haha, no, choice} using the Worker's own counts.
  // On transport/rate-limit/quota failure it degrades to the local-first
  // queue (optimistic counts in localStorage, watcher queues the delta) so
  // a vote is never lost, and rejects with {queued:true, haha, no, choice}.
  function voteBurp(date, choice) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || "")) return Promise.resolve({ ok: false });
    var vm = votedMap();
    var prev = vm[date];
    if (prev === choice || prev === "server" || (prev && prev !== "haha" && prev !== "no")) {
      return Promise.resolve({ ok: false, duplicate: true, silent: true });
    }
    if (prev) return changeBurp(date, prev, choice);
    return post("/vote", { strip_id: date, choice: choice }).then(function (r) {
      var d = (r && r.data) || {};
      if (r.status === 200 && d.ok && !d.duplicate) {
        vm[date] = choice; writeJSON(KEY_VOTED, vm);
        sessionVoted[date] = true;
        var c = countsOf(d.strip);
        // If this Worker build omits the counts, ask for them rather than
        // painting a wrong zero over a counted vote.
        var chain = (c.haha !== null && c.no !== null)
          ? Promise.resolve(c)
          : fetchStripCounts(date).then(function (c2) { return c2.haha !== null ? c2 : c; });
        var status = d.strip && d.strip.status;
        return chain.then(function (cc) {
          var res = { ok: true, date: date, haha: cc.haha, no: cc.no, choice: choice, status: status };
          emit("burp:voted", res);
          return res;
        });
      }
      if (r.status === 410 || d.code === "PRUNED") {
        // Pruned before this vote arrived: nothing was counted, nothing to queue.
        markPruned(date);
        emit("burp:pruned", { date: date });
        return { ok: false, pruned: true, date: date, haha: null, no: null, choice: null };
      }
      if (r.status === 200 && d.ok && d.duplicate) {
        vm[date] = "server"; writeJSON(KEY_VOTED, vm);
        sessionVoted[date] = true;
        // The page showed nothing yet (server-first), so pull the Worker's
        // real counts back onto the widget instead of guessing.
        return fetch(API + "/votes/" + encodeURIComponent(date), { headers: { accept: "application/json" } })
          .then(function (res) { return res.json().catch(function () { return {}; }); })
          .then(function (vd) {
            var c = countsOf(vd && vd.strip);
            var res = { ok: true, duplicate: true, date: date, haha: c.haha, no: c.no, choice: null };
            emit("burp:voted", res);
            return res;
          })
          .catch(function () {
            var res = { ok: true, duplicate: true, date: date, haha: null, no: null, choice: null };
            emit("burp:voted", res);
            return res;
          });
      }
      throw { status: r.status, data: d };
    }).catch(function (err) {
      if (err && err.data && err.data.code) {
        // Coded server refusal: never silent, and don't lose the vote.
        if (err.data.code === "RATE_LIMITED") {
          showBanner("\u23f3 <b>Slow down!</b> Too many votes from your connection &mdash; try again in a minute. Your vote is saved in this browser and will sync automatically.");
        } else if (err.data.code === "DAILY_QUOTA_REACHED") {
          showBanner("\ud83d\udedf <b>Global vote limit reached for today.</b> The shared tally resets at 00:00 UTC (" + nextUtcMidnightLocal() + " your time). Your vote is saved in this browser and will sync automatically once the quota resets.");
        }
      } else if (err && err.status === undefined) {
        showBanner("\ud83d\udce1 <b>Can't reach the voting service right now.</b> Your vote is saved in this browser and will sync automatically once the connection is back.");
      }
      var st = readJSON(KEY_DOESITBURP, {}) || {};
      var cur = st[date] || [0, 0];
      st[date] = choice === "haha" ? [cur[0] + 1, cur[1]] : [cur[0], cur[1] + 1];
      writeJSON(KEY_DOESITBURP, st); // watcher queues the delta for retry
      var vm2 = votedMap(); vm2[date] = choice; writeJSON(KEY_VOTED, vm2);
      sessionVoted[date] = true;
      emit("burp:queued", { date: date, choice: choice });
      return Promise.reject({ queued: true, haha: st[date][0], no: st[date][1], choice: choice });
    });
  }

  // Switch this browser's vote on one strip (Haha <-> No). Server-only: a
  // change is never queued, because the local-first queue only knows how to
  // ADD votes and would count the switch as a second vote. On failure the
  // previous choice stays and the visitor is told to try again.
  function changeBurp(date, prev, choice) {
    var vm = votedMap();
    return post("/vote", { strip_id: date, choice: choice }).then(function (r) {
      var d = (r && r.data) || {};
      if (r.status === 200 && d.ok && d.changed) {
        vm[date] = choice; writeJSON(KEY_VOTED, vm);
        sessionVoted[date] = true;
        var c = countsOf(d.strip);
        var res = { ok: true, changed: true, date: date, haha: c.haha, no: c.no, choice: choice, status: d.strip && d.strip.status };
        emit("burp:voted", res);
        return res;
      }
      if (r.status === 410 || d.code === "PRUNED") {
        markPruned(date);
        emit("burp:pruned", { date: date });
        return { ok: false, pruned: true, date: date, haha: null, no: null, choice: prev };
      }
      if (r.status === 200 && d.ok && d.duplicate) {
        // No switch happened; trust the server's record of our choice.
        var known = d.choice === "haha" || d.choice === "no" ? d.choice : null;
        vm[date] = known || "server"; writeJSON(KEY_VOTED, vm);
        return fetchStripCounts(date).catch(function () { return { haha: null, no: null }; }).then(function (c) {
          return { ok: true, duplicate: true, date: date, haha: c.haha, no: c.no, choice: known, message: d.message };
        });
      }
      throw { status: r.status, data: d };
    }).catch(function (err) {
      if (err && err.ok) return err;
      var code = err && err.data && err.data.code;
      showBanner(code === "RATE_LIMITED"
        ? "\u23f3 <b>Slow down!</b> Too many votes from your connection &mdash; try changing your vote again in a minute."
        : code === "DAILY_QUOTA_REACHED"
          ? "\ud83d\udedf <b>Global vote limit reached for today.</b> Vote changes work again after 00:00 UTC (" + nextUtcMidnightLocal() + " your time)."
          : "\u26a0\ufe0f <b>Couldn't change your vote.</b> Your earlier vote still counts &mdash; try again in a moment.");
      return Promise.reject({ changeFailed: true, haha: null, no: null, choice: prev });
    });
  }

  // Bind every .burp[data-id] widget on the page: paint local state first,
  // wire the two buttons to the server-first flow, and (month pages) repaint
  // from shared counts as soon as they land.
  function bindBurpWidgets() {
    injectWidgetCss();
    if (!document.querySelectorAll) return;
    var els = document.querySelectorAll(".burp[data-id]");
    var vm = votedMap(), store = readJSON(KEY_DOESITBURP, {});
    Array.prototype.forEach.call(els, function (el) {
      var date = el.getAttribute("data-id");
      var c = store[date] || [0, 0];
      paintBurp(el, c[0], c[1], myChoiceOf(vm[date]), vm[date] === "server" ? "You already voted for this strip." : null);
      var ha = el.querySelector(".ha"), nb = el.querySelector(".no");
      if (ha) ha.onclick = function () { widgetClick(el, "haha"); };
      if (nb) nb.onclick = function () { widgetClick(el, "no"); };
    });
    var ym = currentYM();
    if (ym) monthCached(ym).then(function (d) {
      if (!d || !d.ok || !d.strips) return;
      monthCache[ym] = { at: Date.now(), promise: Promise.resolve(d) };
      var vmx = votedMap();
      d.strips.forEach(function (s) {
        if (s.status === "pruned") { markPruned(s.date); return; }
        fillR2Image(s);
        var el = document.querySelector('.burp[data-id="' + s.date + '"]');
        if (!el) return;
        // Skip dates voted this session: their widget already shows the
        // server's fresh post-vote counts, and this snapshot predates them.
        if (sessionVoted[s.date]) return;
        paintBurp(el, s.haha || 0, s.no || 0, myChoiceOf(vmx[s.date]), vmx[s.date] === "server" ? "You already voted for this strip." : null);
      });
    }).catch(function () { r2Unavailable(); });
  }

  function widgetClick(el, choice) {
    var date = el.getAttribute("data-id");
    var prev = votedMap()[date];
    if (prev && (prev === choice || (prev !== "haha" && prev !== "no"))) return;
    var ha = el.querySelector(".ha"), nb = el.querySelector(".no");
    if (ha) ha.disabled = true;
    if (nb) nb.disabled = true; // in-flight guard against double clicks
    // Instant echo: bump the last painted counts by one the moment the click
    // lands so the visitor sees acknowledgement before the Worker answers;
    // the server's reply (or the queue's optimistic value) replaces it after.
    if (!prev && el.getAttribute("data-rated") !== "1") {
      var eh = (parseInt(el.getAttribute("data-haha"), 10) || 0) + (choice === "haha" ? 1 : 0);
      var en = (parseInt(el.getAttribute("data-no"), 10) || 0) + (choice === "no" ? 1 : 0);
      var spE = el.querySelector(".burp-tally");
      if (spE) spE.textContent = tallyText(eh, en, choice);
      el.setAttribute("data-haha", eh);
      el.setAttribute("data-no", en);
    }
    voteBurp(date, choice).then(function (res) {
      if (res.pruned) return; // markPruned already replaced the strip
      if (res.status === "pruned") {
        // This very vote tipped it over: show the result, then remove it.
        paintBurp(el, res.haha, res.no, res.choice);
        markPruned(date, true);
        return;
      }
      var mine = res.choice || myChoiceOf(votedMap()[date]);
      paintBurp(el, res.haha, res.no, mine,
        res.duplicate && !mine ? "This strip already has your vote." : null);
      if (res.duplicate) showBanner("\u2139\ufe0f " + escapeHtml(res.message || "You already voted for this strip - one vote per strip."));
    }).catch(function (res) {
      // A failed switch keeps the earlier vote: repaint from what's on screen.
      if (res && res.changeFailed) {
        paintBurp(el, parseInt(el.getAttribute("data-haha"), 10) || 0, parseInt(el.getAttribute("data-no"), 10) || 0, res.choice);
        return;
      }
      paintBurp(el, res.haha, res.no, res.choice);
    });
  }

  // ------------------------------------------------- boot

  function boot() {
    snapshot();
    migrateOnce();
    warmMonthCache();
    bindBurpWidgets();
    showExperimentNotice();
    if (pending().length) flush();
    // Arm the retry sweep unconditionally: the queue is usually empty at boot
    // and fills with the visitor's first vote minutes later.
    setInterval(function () { if (pending().length) flush(); }, RETRY_MS);
    window.addEventListener("online", function () { if (pending().length) flush(); });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  // public hook (used by generator-built pages / QA)
  window.BurpSync = {
    api: API,
    flush: flush,
    queue: queue,
    pending: pending,
    anon: anonId,
    // shared-tally reads (server is the source of truth for displayed counts)
    // month() is cache-deduped: the boot warm-up and the page's sharedSync
    // share one in-flight request; refreshServerTallies bypasses the cache.
    month: monthCached,
    leaderboard: function (type) {
      return fetch(API + "/leaderboard?type=" + encodeURIComponent(type || "burp"), { headers: { accept: "application/json" } })
        .then(function (res) { return res.json().catch(function () { return {}; }); });
    },
    voted: function (ids) {
      return post("/voted", { anon_id: anonId(), ids: ids });
    },
    duelPair: function () {
      return fetch(API + "/duel-pair", { headers: { accept: "application/json" } })
        .then(function (res) { return res.json().catch(function () { return {}; }); });
    },
    // Direct server-authoritative writes (awaited, result-driven UI).
    // These bypass the local-first queue: the server is the source of truth.
    vote: function (date, choice) {
      return post("/vote", { strip_id: date, choice: choice });
    },
    // Shared widget API (month pages bind automatically at boot; burp.html
    // drives the same flow for its dynamic bout cards).
    bindBurpWidgets: bindBurpWidgets,
    // Community pruning: one random pending strip (skip = recent dates) and
    // the approved-only gallery.
    reviewNext: function (skip) {
      var q = skip && skip.length ? "?skip=" + encodeURIComponent(skip.slice(-20).join(",")) : "";
      return fetch(API + "/queue" + q, { headers: { accept: "application/json" }, cache: "no-store" })
        .then(function (res) { return res.json().catch(function () { return {}; }); });
    },
    gallery: function (page) {
      return fetch(API + "/strips?page=" + (page || 1), { headers: { accept: "application/json" } })
        .then(function (res) { return res.json().catch(function () { return {}; }); });
    },
    markPruned: markPruned,
    experimentUrl: EXPERIMENT_URL,
    siteRoot: SITE_ROOT,
    paintBurp: paintBurp,
    voteBurp: voteBurp,
    tallyText: tallyText,
    myChoiceOf: myChoiceOf,
    votedMap: votedMap,
    // Single-strip counts (used to repaint after a duplicate-vote answer).
    votes: function (date) {
      return fetch(API + "/votes/" + encodeURIComponent(date), { headers: { accept: "application/json" } })
        .then(function (res) { return res.json().catch(function () { return {}; }); });
    },
    // duel(winner, loser, duelToken): pass the strip objects from /duel-pair
    // ({id, date}) plus the signed duel_token; the server verifies the token
    // before applying the bout. Legacy (date, date, no token) still posts but
    // will be rejected server-side as INVALID_DUEL_TOKEN.
    duel: function (winner, loser, duelToken) {
      var body = { duel_token: duelToken || "" };
      if (winner && typeof winner === "object") {
        body.winner_id = winner.id; body.winner_date = winner.date;
      } else { body.winner_date = winner; }
      if (loser && typeof loser === "object") {
        body.loser_id = loser.id; body.loser_date = loser.date;
      } else { body.loser_date = loser; }
      // Matchup votes move Elo, not the burp tallies, but the footer Vote
      // Breakdown Bar still re-syncs on every confirmed bout so the shared
      // counters stay true for everyone (other visitors' votes included).
      return post("/duel", body).then(function (r) {
        var d = (r && r.data) || {};
        if (r.status === 200 && d.ok && !d.duplicate) {
          emit("burpsync:duel-voted", { winner: body.winner_date || "", loser: body.loser_date || "" });
        }
        return r;
      });
    },
  };
})();
