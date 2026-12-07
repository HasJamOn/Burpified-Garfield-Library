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
  // drains the queue. Mirrors the page's inline tally format exactly; the
  // "you voted" suffix is preserved from this browser's voted map so the
  // visitor keeps their confirmed state. Bypasses the cache on purpose.
  function refreshServerTallies() {
    var ym = currentYM();
    if (!ym || !document.querySelector(".burp-tally")) return;
    monthFetch(ym).then(function (d) {
      if (!d || !d.ok || !d.strips) return;
      monthCache[ym] = { at: Date.now(), promise: Promise.resolve(d) };
      var votedMap = readJSON("doesItBurp.voted.v1", {}) || {};
      d.strips.forEach(function (s) {
        var el = document.querySelector('.burp[data-id="' + s.date + '"]');
        if (!el || !el.querySelector) return;
        var sp = el.querySelector(".burp-tally");
        if (!sp) return;
        var haha = s.haha || 0, no = s.no || 0;
        sp.textContent = (haha + no)
          ? (haha + " Hahaha \u00B7 " + no + " No" + (votedMap[s.date] ? " \u00B7 you voted" : ""))
          : "unrated \u2014 cast the first vote!";
      });
    }).catch(function () {});
  }

  // ------------------------------------------------- boot

  function boot() {
    snapshot();
    migrateOnce();
    warmMonthCache();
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
      return post("/duel", body);
    },
  };
})();
