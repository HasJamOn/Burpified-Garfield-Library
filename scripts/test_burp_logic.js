// Unit tests for the shared voting client (assets/js/voting-client.js)
// and its honeypot / queue / flush logic, plus the wiring embedded in
// archive/burp.html and the month pages, plus the Worker's hardening
// (CORS origin allowlist, HMAC duel tokens with expiry + jti, salted IP
// dedup) exercised against the real worker/src/index.js module.
// Run: node scripts/test_burp_logic.js   (from anywhere)
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { pathToFileURL } = require("url");

const ROOT = path.join(__dirname, "..");
const clientSrc = fs.readFileSync(path.join(ROOT, "assets", "js", "voting-client.js"), "utf8");

let pass = 0, fail = 0;
function t(name, cond) {
  if (cond) { pass++; }
  else { fail++; fs.writeSync(2, "FAIL: " + name + "\n"); } // fd 2 direct: never swallowed by console patches
}
function tick() { return new Promise((r) => setTimeout(r, 0)); }

// ------------------------------------------------------------- DOM stubs
// Minimal browser surface voting-client.js touches: window, document,
// localStorage (Storage.prototype is monkey-patched by the client), fetch,
// crypto. Each test boots a FRESH sandbox so state never leaks between them.
function makeSandbox(opts) {
  opts = opts || {};
  const store = new Map(opts.preset || []);
  const listeners = {};
  const calls = []; // recorded fetch calls

  class Storage {
    getItem(k) { return store.has(k) ? store.get(k) : null; }
    setItem(k, v) { store.set(k, String(v)); }
    removeItem(k) { store.delete(k); }
    clear() { store.clear(); }
  }

  const body = {
    _children: [],
    appendChild(c) { this._children.push(c); return c; },
  };
  const document = {
    readyState: "complete",
    body,
    _els: {},
    getElementById(id) { return this._els[id] || null; },
    querySelector(sel) {
      if (sel === 'input[name="website"]') return this._els["__hp_named"] || null;
      return null;
    },
    createElement(tag) {
      return {
        tagName: tag, style: { cssText: "" }, attrs: {}, children: [],
        setAttribute(k, v) { this.attrs[k] = v; },
        appendChild(c) { this.children.push(c); if (c.id === "burp-sync-banner-msg") this._msg = c; return c; },
        // the client addresses its banner msg via querySelector("#burp-sync-banner-msg")
        querySelector(sel) { return sel === "#burp-sync-banner-msg" ? (this._msg || null) : null; },
        set innerHTML(v) { this._html = v; }, get innerHTML() { return this._html || ""; },
      };
    },
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
  };
  // footer slot for the Vote Breakdown Bar (vote-breakdown.js renders into it)
  if (opts.container) document._els["vote-breakdown"] = opts.container;
  if (opts.honeypot) {
    if (opts.honeypot.id) document._els["burp-hp"] = { value: opts.honeypot.id };
    else document._els["__hp_named"] = { value: opts.honeypot.named };
  }

  function fetchStub(url, init) {
    const bodyObj = init && init.body ? JSON.parse(init.body) : {};
    const rec = { url, method: (init && init.method) || "GET", body: bodyObj };
    calls.push(rec);
    const responder = opts.fetch;
    if (!responder) return Promise.resolve({ status: 200, json: () => Promise.resolve({ ok: true }) });
    const r = responder(rec, calls.length);
    if (r === "REJECT") return Promise.reject(new Error("network down"));
    return Promise.resolve({ status: r.status || 200, json: () => Promise.resolve(r.data || {}) });
  }

  const win = {
    localStorage: new Storage(),
    crypto: { getRandomValues(a) { for (let i = 0; i < a.length; i++) a[i] = (i * 37 + 11) % 256; return a; } },
    fetch: fetchStub,
    addEventListener(ev, fn) { (listeners[ev] = listeners[ev] || []).push(fn); },
    setInterval: () => 0,
    // dispatchEvent + CustomEvent so tests can drive the vote events that
    // voting-client emits and vote-breakdown.js listens for.
    dispatchEvent(ev) { (listeners[ev && ev.type] || []).forEach((fn) => fn(ev)); return true; },
    setTimeout: (fn) => { fn(); return 0; },
    Storage,
  };
  win.window = win;
  win.document = document;
  win.Storage = Storage;
  win.CustomEvent = function (type, opts) { return { type: type, detail: (opts && opts.detail) || {} }; };

  vm.runInNewContext(clientSrc, win, { filename: "voting-client.js" });
  return { win, document, store, calls, listeners };
}

function pendingOf(sb) {
  return JSON.parse(sb.store.get("burpSync.pending") || "[]");
}

(async function main() {
  // ------------------------------------------------ anon id
  {
    const sb = makeSandbox();
    const id = sb.win.BurpSync.anon();
    t("anon id generated and persisted", typeof id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(id) && sb.store.get("burpSync.anon") === id);
    t("anon id stable across calls", sb.win.BurpSync.anon() === id);
  }

  // ------------------------------------------------ honeypot
  {
    const sb = makeSandbox({ honeypot: { id: "spam.example" } });
    await sb.win.BurpSync.vote("1982-06-12", "haha");
    const c = sb.calls[0];
    t("honeypot #burp-hp value sent as website", c.url.endsWith("/vote") && c.body.website === "spam.example");
    t("anon_id attached to writes", /^[A-Za-z0-9_-]{8,64}$/.test(c.body.anon_id));
  }
  {
    const sb = makeSandbox({ honeypot: { named: "" } });
    await sb.win.BurpSync.vote("1982-06-12", "haha");
    t("empty honeypot field -> empty website", sb.calls[0].body.website === "");
  }

  // ------------------------------------------------ duel body shapes (server-authoritative v3)
  {
    const sb = makeSandbox();
    await sb.win.BurpSync.duel({ id: 7, date: "1982-06-12" }, { id: 9, date: "2001-03-05" }, "tok123");
    const b = sb.calls[0].body;
    t("duel sends ids+dates+token for strip objects",
      b.winner_id === 7 && b.winner_date === "1982-06-12" && b.loser_id === 9 && b.loser_date === "2001-03-05" && b.duel_token === "tok123");
  }
  {
    const sb = makeSandbox();
    await sb.win.BurpSync.duel("1982-06-12", "2001-03-05"); // legacy v2-era shape
    const b = sb.calls[0].body;
    t("legacy duel sends dates only, empty token", b.winner_date === "1982-06-12" && b.loser_date === "2001-03-05" && b.duel_token === "" && b.winner_id === undefined);
  }

  // ------------------------------------------------ widget tally payload shapes
  // Regression lock for the "no votes yet" bug: the Worker's /vote and
  // /votes/:date answers use stripView keys (haha/no), while older payloads
  // used burp_haha/burp_no. voteBurp must accept either shape, and when a
  // response omits counts entirely it must re-fetch /votes/:date instead of
  // painting 0/0 over a counted vote.
  {
    const sb = makeSandbox({ fetch: (rec) => ({ status: 200, data: { ok: true, strip: { date: "2000-11-19", haha: 2, no: 1, votes: 3 } } }) });
    const res = await sb.win.BurpSync.voteBurp("2000-11-19", "haha");
    t("voteBurp reads stripView haha/no keys", res.ok && res.haha === 2 && res.no === 1 && res.choice === "haha");
  }
  {
    const sb = makeSandbox({ fetch: (rec) => ({ status: 200, data: { ok: true, strip: { burp_haha: 5, burp_no: 4 } } }) });
    const res = await sb.win.BurpSync.voteBurp("2000-11-19", "no");
    t("voteBurp reads legacy burp_haha/burp_no keys", res.ok && res.haha === 5 && res.no === 4);
  }
  {
    let votesFetched = 0;
    const sb = makeSandbox({ fetch: (rec) => {
      if (rec.url.endsWith("/votes/2000-11-19")) { votesFetched++; return { status: 200, data: { ok: true, strip: { haha: 7, no: 2 } } }; }
      return { status: 200, data: { ok: true } }; // /vote answer without counts
    } });
    const res = await sb.win.BurpSync.voteBurp("2000-11-19", "haha");
    t("voteBurp falls back to /votes when reply lacks counts",
      res.ok && res.haha === 7 && res.no === 2 && votesFetched === 1);
  }
  {
    const sb = makeSandbox({ fetch: (rec) => ({ status: 200, data: { ok: true, duplicate: true, strip: { haha: 1, no: 9 } } }) });
    const res = await sb.win.BurpSync.voteBurp("2000-11-19", "no");
    t("duplicate branch reports stripView haha/no counts", res.ok && res.duplicate === true && res.haha === 1 && res.no === 9);
  }
  {
    // paintBurp must keep the last real tally when counts are unknown (null),
    // never clobber it with the empty state.
    const sb = makeSandbox();
    const tally = { textContent: "" };
    const el = {
      _attrs: {},
      setAttribute(k, v) { this._attrs[k] = v; },
      getAttribute(k) { return this._attrs[k] !== undefined ? this._attrs[k] : null; },
      querySelector(sel) { return sel === ".burp-tally" ? tally : null; },
    };
    sb.win.BurpSync.paintBurp(el, 3, 1, "haha");
    const painted = tally.textContent;
    sb.win.BurpSync.paintBurp(el, null, null, null, null);
    t("paintBurp writes a labelled tally", /Haha\s*3/.test(painted) && /No\s*1/.test(painted));
    t("paintBurp with null counts does not rewrite the tally", tally.textContent === painted);
    t("paintBurp records counts as data attributes", String(el.getAttribute("data-haha")) === "3" && String(el.getAttribute("data-no")) === "1");
  }

  // ------------------------------------------------ queue basics
  {
    const sb = makeSandbox();
    sb.win.BurpSync.queue({ kind: "burp", date: "2020-01-01", choice: "haha" });
    let q = pendingOf(sb);
    t("queue stores item with kind/payload", q.length === 1 && q[0].t === "burp" && q[0].p.date === "2020-01-01");
    // same-millisecond uniqueness (the queueSeq fix)
    sb.win.BurpSync.queue({ kind: "burp", date: "2020-01-02", choice: "no" });
    sb.win.BurpSync.queue({ kind: "burp", date: "2020-01-03", choice: "haha" });
    q = pendingOf(sb);
    t("queue ts unique even within same millisecond", new Set(q.map((x) => x.ts)).size === 3);
    for (let i = 0; i < 600; i++) sb.win.BurpSync.queue({ kind: "burp", date: "2021-01-01", choice: "no" });
    t("queue capped at 500", pendingOf(sb).length === 500);
  }

  // ------------------------------------------------ flush: success drops item
  {
    const sb = makeSandbox({ fetch: () => ({ status: 200, data: { ok: true } }) });
    sb.win.BurpSync.queue({ kind: "burp", date: "1999-12-31", choice: "haha" });
    sb.win.BurpSync.flush();
    await tick(); await tick();
    t("successful flush empties queue", pendingOf(sb).length === 0);
    t("flush posted /vote with strip_id+choice", sb.calls[0].url.endsWith("/vote") && sb.calls[0].body.strip_id === "1999-12-31" && sb.calls[0].body.choice === "haha");
  }

  // ------------------------------------------------ flush: INVALID_DUEL_TOKEN drops the item
  {
    const sb = makeSandbox({ fetch: () => ({ status: 400, data: { ok: false, code: "INVALID_DUEL_TOKEN" } }) });
    sb.win.BurpSync.queue({ kind: "duel", winner: "1982-06-12", loser: "2001-03-05" }); // legacy: no token
    sb.win.BurpSync.flush();
    await tick(); await tick();
    t("INVALID_DUEL_TOKEN drops the dead item (no infinite retry)", pendingOf(sb).length === 0);
    t("legacy bout posts without winner_id", sb.calls[0].body.winner_id === undefined);
  }

  // ------------------------------------------------ flush: rate limit keeps queue, shows banner
  {
    const sb = makeSandbox({ fetch: () => ({ status: 429, data: { ok: false, code: "RATE_LIMITED" } }) });
    sb.win.BurpSync.queue({ kind: "burp", date: "1990-05-05", choice: "no" });
    sb.win.BurpSync.flush();
    await tick(); await tick();
    t("429 RATE_LIMITED keeps item queued", pendingOf(sb).length === 1);
    const banner = sb.document.body._children.find((c) => c.id === "burp-sync-banner");
    t("rate-limit banner shown", banner && banner.style.display === "block" && /Slow down/i.test((banner._msg || {})._html || ""));
  }

  // ------------------------------------------------ flush: quota keeps queue
  {
    const sb = makeSandbox({ fetch: () => ({ status: 503, data: { ok: false, code: "DAILY_QUOTA_REACHED" } }) });
    sb.win.BurpSync.queue({ kind: "burp", date: "1990-05-05", choice: "no" });
    sb.win.BurpSync.flush();
    await tick(); await tick();
    t("503 DAILY_QUOTA_REACHED keeps item queued", pendingOf(sb).length === 1);
    const banner = sb.document.body._children.find((c) => c.id === "burp-sync-banner");
    t("quota banner mentions UTC reset", banner && /00:00 UTC/i.test((banner._msg || {})._html || ""));
  }

  // ------------------------------------------------ flush: network error contained (no unhandled rejection, flushing resets)
  {
    let unhandled = false;
    const onUH = () => { unhandled = true; };
    process.on("unhandledRejection", onUH);
    const sb = makeSandbox({ fetch: () => "REJECT" });
    sb.win.BurpSync.queue({ kind: "burp", date: "1991-01-01", choice: "haha" });
    sb.win.BurpSync.flush();
    await tick(); await tick(); await tick();
    t("network error: no unhandled rejection", !unhandled);
    t("network error: item survives for retry", pendingOf(sb).length === 1);
    const before = sb.calls.length;
    sb.win.BurpSync.flush(); // must not be blocked by a stuck flushing flag
    await tick(); await tick();
    t("flushing flag reset after failure (retry works)", sb.calls.length > before);
    process.removeListener("unhandledRejection", onUH);
  }

  // ------------------------------------------------ localStorage watcher: doesItBurp diffs
  {
    // Offline responder: flush attempts fail, so queued items stay put — that
    // lets us assert the diffing while also proving a NEW vote auto-flushes
    // immediately instead of waiting for the 5-minute retry sweep.
    const sb = makeSandbox({ fetch: () => "REJECT" });
    sb.win.localStorage.setItem("doesItBurp.v1", JSON.stringify({ "1982-06-12": [1, 0] }));
    await tick(); await tick();
    t("new doesItBurp tally queues one burp vote", pendingOf(sb).length === 1 && pendingOf(sb)[0].p.choice === "haha");
    t("queued vote auto-flushes without waiting for the retry sweep",
      sb.calls.some((c) => c.url.endsWith("/vote") && c.body.strip_id === "1982-06-12" && c.body.choice === "haha"));
    sb.win.localStorage.setItem("doesItBurp.v1", JSON.stringify({ "1982-06-12": [1, 1], "2020-02-02": [0, 1] }));
    await tick(); await tick();
    t("increment diffs into exactly the new votes", pendingOf(sb).length === 3);
  }

  // ------------------------------------------------ flush: duplicate vote is surfaced, not swallowed
  {
    const sb = makeSandbox({ fetch: () => ({ status: 200, data: { ok: true, duplicate: true, message: "You already voted for this strip." } }) });
    sb.win.BurpSync.queue({ kind: "burp", date: "1999-12-31", choice: "haha" });
    sb.win.BurpSync.flush();
    await tick(); await tick();
    t("duplicate drops the queue item", pendingOf(sb).length === 0);
    const banner = sb.document.body._children.find((c) => c.id === "burp-sync-banner");
    t("duplicate shows the server's message instead of failing silently",
      banner && banner.style.display === "block" && /already voted/i.test((banner._msg || {})._html || ""));
  }

  // ------------------------------------------------ one-time migration (boot with pre-existing v2 history)
  {
    const sb = makeSandbox({
      preset: [["burpVsBurp.v2", JSON.stringify({ bouts: 2, v: {}, e: {}, skips: 0, hist: [{ w: "a", l: "b" }, { w: "c", l: "d" }] })]],
      fetch: () => ({ status: 200, data: { ok: true } }),
    });
    await tick(); await tick(); await tick();
    const mig = sb.calls.filter((c) => c.url.endsWith("/migrate"));
    t("migration posts /migrate exactly once", mig.length === 1);
    t("migration carries both bouts", mig.length === 1 && mig[0].body.items.length === 2 && mig[0].body.items[0].kind === "duel");
    t("migration flag set after success", sb.store.get("burpSync.migrated") === "1");
  }
  {
    // migration failure: flag NOT set, so next load retries (idempotent server-side)
    const sb = makeSandbox({
      preset: [["burpVsBurp.v2", JSON.stringify({ bouts: 1, hist: [{ w: "a", l: "b" }] })]],
      fetch: () => "REJECT",
    });
    await tick(); await tick(); await tick();
    t("failed migration leaves flag unset for retry", sb.store.get("burpSync.migrated") !== "1");
  }

  // ------------------------------------------------ wiring checks in generated HTML
  {
    const burp = fs.readFileSync(path.join(ROOT, "archive", "burp.html"), "utf8");
    t("burp.html loads voting-client.js with defer", /src="\.\.\/assets\/js\/voting-client\.js"\s+defer/.test(burp));
    t("burp.html boot waits for deferred BurpSync", /window\.addEventListener\("load"/.test(burp));
    // Duel image resilience: votes unlock only after both strip images decode.
    t("burp.html arms duel images via decode()", /img\.decode\(\)/.test(burp));
    t("burp.html has onerror fallback for duel images", /img\.onerror/.test(burp));
    t("burp.html never votes on an unloaded strip", /!imgReady\[side\]/.test(burp) && /imgReady\[0\] && imgReady\[1\]/.test(burp));
    t("burp.html re-rolls on CONFLICT_ELO", /CONFLICT_ELO/.test(burp));
    const month = fs.readFileSync(path.join(ROOT, "archive", "1978", "1978-06.html"), "utf8");
    t("month page uses ../../assets path", /src="\.\.\/\.\.\/assets\/js\/voting-client\.js"/.test(month));
    // The bespoke month voting script is gone: pages carry only the canonical
    // widget markup and let assets/js/voting-client.js bind + drive everything.
    t("month widgets use the canonical markup contract",
      /<div class="burp" data-id="\d{4}-\d{2}-\d{2}">[\s\S]{0,400}?class="burp-tally"/.test(month)
      && !/sharedSync|BURP_MONTH_SCRIPT/.test(month));
    t("month page keeps honeypot markup", /burp-hp|name="website"/.test(month));
    // Month-page CLS hardening: lazy loading + descriptive alt + reserved box.
    t("month img: lazy + descriptive Burpified alt", /<img src="strips\/[^"]+" alt="Garfield strip \d{4}-\d{2}-\d{2} \(Burpified\)" loading="lazy"/.test(month));
    t("month img: width/height reserved for CLS", /loading="lazy" width="\d+" height="\d+">/.test(month));
    const dimMatch = month.match(/<img src="strips\/(1978-06-19\.png)"[^>]*width="(\d+)" height="(\d+)">/);
    if (dimMatch) {
      const head = fs.readFileSync(path.join(ROOT, "archive", "1978", "strips", dimMatch[1])).subarray(0, 24);
      t("month img: width/height match the real PNG IHDR",
        head.readUInt32BE(16) === +dimMatch[2] && head.readUInt32BE(20) === +dimMatch[3]);
    } else {
      t("month img: width/height match the real PNG IHDR", false);
    }
  }

  // ------------------------------------------------ duel image path regression
  // The bout cards set <img src> and the "full size" href from srcOf(date).
  // Guard against the two path bugs seen historically: a duplicated
  // archive/archive prefix and root-relative /archive/... paths (broken when
  // archive/ is the Pages publish root). Then round-trip EVERY strip date on
  // disk: the path srcOf() builds must resolve to a real file relative to
  // archive/ (burp.html's own directory), which is what the browser loads.
  {
    const burpSrc = fs.readFileSync(path.join(ROOT, "archive", "burp.html"), "utf8");
    const fn = burpSrc.match(/function srcOf\(date, img\)\s*\{[^}]+\}/);
    t("burp.html still defines srcOf(date, img)", !!fn);
    if (fn) {
      const c2 = {}; vm.runInNewContext(fn + "\nthis.srcOf = srcOf;", c2);
      t("srcOf prefers the Worker R2 URL when given", c2.srcOf("2002-07-24", "https://img.example/k.png") === "https://img.example/k.png");
    }
    if (fn) {
      const ctx = {};
      vm.runInNewContext(fn + "\nthis.srcOf = srcOf;", ctx);
      const srcOf = ctx.srcOf;
      const p1 = srcOf("2002-07-24");
      t("srcOf yields YYYY/strips/YYYY-MM-DD.png", p1 === "2002/strips/2002-07-24.png");
      t("srcOf path is relative (no leading slash)", !p1.startsWith("/") && !p1.startsWith("./"));
      t("srcOf never duplicates archive/ or archive/archive/", !/archive/.test(p1));
      // cards + lightbox + full-size link all go through srcOf
      // renderCard now arms each card image through armImage(i, url) (decode/
      // onerror-gated voting); the URL must still come from srcOf(s.date).
      t("img src wired through srcOf", /armImage\(i, srcOf\(s\.date, s\.image\)\)/.test(burpSrc) && /img\.src = url/.test(burpSrc));
      t("full-size href wired through srcOf", /\$\("full" \+ i\)\.href = srcOf\(s\.date, s\.image\)/.test(burpSrc));
      // every strip file on disk must be reachable at the path srcOf builds
      const archiveDir = path.join(ROOT, "archive");
      let dates = 0, missing = 0, firstMissing = "";
      // After the R2 move the PNGs leave the repo: the manifest (dates +
      // sizes only) is then the corpus, and images come from the Worker.
      const manifestPath = path.join(archiveDir, "strips_manifest.json");
      const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")).strips || {} : null;
      if (manifest) {
        const md = Object.keys(manifest).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d));
        dates = md.length;
        t("manifest entries carry [width, height] only", md.every((d) => Array.isArray(manifest[d]) && manifest[d].length === 2 &&
          manifest[d].every((n) => Number.isInteger(n) && n > 0)));
      }
      for (const y of manifest ? [] : fs.readdirSync(archiveDir)) {
        if (!/^[0-9]{4}$/.test(y)) continue;
        const sdir = path.join(archiveDir, y, "strips");
        if (!fs.existsSync(sdir)) { t("year dir " + y + " has strips/", false); continue; }
        for (const f of fs.readdirSync(sdir)) {
          if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}\.png$/.test(f)) continue;
          dates++;
          const d = f.slice(0, 10);
          if (srcOf(d) !== path.join(y, "strips", f).split(path.sep).join("/")) { missing++; firstMissing = d; continue; }
          if (!fs.existsSync(path.join(archiveDir, srcOf(d)))) { missing++; firstMissing = firstMissing || d; }
        }
      }
      // Shrinks as the community prunes (scripts/sync_pruned_deletions.py).
      t("strip corpus non-empty (sanity)", dates > 1000);
      t("every archived strip resolves at its srcOf path", missing === 0,
        );
      if (missing) console.error("  first unresolved date: " + firstMissing + " (" + missing + " total)");
    }
  }

  // ------------------------------------------------ worker source sanity
  {
    const wk = fs.readFileSync(path.join(ROOT, "worker", "src", "index.js"), "utf8");
    t("worker verifies duel_token", /INVALID_DUEL_TOKEN/.test(wk) && /HMAC|importKey|signDuelToken|verifyDuelToken/i.test(wk));
    t("worker has CORS preflight", /OPTIONS/.test(wk) && /access-control-allow-origin/i.test(wk));
    t("worker has 24h IP dedup", /IP_DEDUP_TTL_SECONDS/.test(wk));
    t("worker silently accepts honeypot bots", /honeypotTripped/.test(wk));
    t("worker duel token carries a jti nonce", /randomJti|"dt:"/.test(wk) && /duelJti/.test(wk));
    t("worker logs structured JSON errors", /JSON\.stringify\(\{[^}]*level: "error"/.test(wk));
    // Tally/atomicity hardening (bc4ebc4 follow-up).
    t("worker tallies increment atomically (no read-modify-write)",
      /burp_haha = burp_haha \+ 1/.test(wk) && /burp_no = burp_no \+ 1/.test(wk) &&
      /wins = wins \+ 1/.test(wk) && /losses = losses \+ 1/.test(wk));
    t("worker duel Elo writes are compare-and-swap", /WHERE id = \? AND elo = \?/.test(wk));
    t("worker surfaces CONFLICT_ELO on a stale rating", /CONFLICT_ELO/.test(wk));
    t("worker retries CAS Elo collisions in a bounded loop", /CAS_MAX_ATTEMPTS\s*=\s*\d+/.test(wk) && /for \(let attempt = 1; ; attempt\+\+\)/.test(wk) && /attempt >= CAS_MAX_ATTEMPTS/.test(wk));
    t("worker prunes expired dedup rows probabilistically", /PRUNE_PROBABILITY/.test(wk) && /expires_at < \?/.test(wk));
  }

  // ------------------------------------------------ worker module hardening tests
  // /vote: changing your mind moves the vote exactly once.
  {
    const tmp = path.join(os.tmpdir(), "burp-votes-switch.mjs");
    fs.copyFileSync(path.join(ROOT, "worker", "src", "index.js"), tmp);
    const W = await import(pathToFileURL(tmp).href);
    const st = { dedup: new Map(), haha: 0, no: 0 };
    const run = (sql, a) => {
      if (/INSERT OR IGNORE INTO vote_dedup/.test(sql)) {
        if (st.dedup.has(a[0])) return 0;
        st.dedup.set(a[0], /choice/.test(sql) ? a[2] : null); return 1;
      }
      if (/UPDATE strips SET burp_haha = burp_haha \+ 1, burp_no = burp_no - 1/.test(sql)) {
        if (st.dedup.get(a[1]) !== a[2]) return 0; st.haha++; st.no--; return 1;
      }
      if (/UPDATE strips SET burp_no = burp_no \+ 1, burp_haha = burp_haha - 1/.test(sql)) {
        if (st.dedup.get(a[1]) !== a[2]) return 0; st.no++; st.haha--; return 1;
      }
      if (/UPDATE vote_dedup SET choice/.test(sql)) {
        if (st.dedup.get(a[1]) !== a[2]) return 0; st.dedup.set(a[1], a[0]); return 1;
      }
      if (/burp_haha = burp_haha \+ 1, burp_votes/.test(sql)) { st.haha++; return 1; }
      if (/burp_no = burp_no \+ 1, burp_votes/.test(sql)) { st.no++; return 1; }
      return 1;
    };
    const stmt = (sql) => ({ sql, a: [], bind(...x) { this.a = x; return this; },
      async run() { return { meta: { changes: run(this.sql, this.a) } }; },
      async first() {
        if (/SELECT choice FROM vote_dedup/.test(this.sql)) return st.dedup.has(this.a[0]) ? { choice: st.dedup.get(this.a[0]) } : null;
        return { id: 5, strip_date: "1990-01-05", burp_haha: st.haha, burp_no: st.no, burp_votes: st.haha + st.no };
      } });
    const env = { SALT: "switch-test-salt-padded-to-32-chars-xx", TOTAL_STRIPS: "17699",
      DB: { prepare: stmt, batch: async (ss) => ss.map((x) => ({ meta: { changes: run(x.sql, x.a) } })) } };
    const vote = async (choice, anon, ip) => JSON.parse(await (await W.handleVote(
      { headers: { get: (h) => (h === "cf-connecting-ip" ? ip : null) }, json: async () => ({ strip_id: 5, choice, anon_id: anon }) }, env)).text());
    const a = await vote("haha", "anonSWITCH1", "192.0.2.1");
    t("switch: first vote counts", a.ok && !a.duplicate && st.haha === 1 && st.no === 0);
    const b = await vote("no", "anonSWITCH1", "192.0.2.1");
    t("switch: other choice moves the vote", b.changed === true && st.haha === 0 && st.no === 1 && b.strip.no === 1);
    const c = await vote("no", "anonSWITCH1", "192.0.2.1");
    t("switch: same choice again is a duplicate", c.duplicate === true && c.choice === "no" && st.no === 1);
    const d = await vote("haha", "anonSWITCH1", "192.0.2.1");
    t("switch: can switch back", d.changed === true && st.haha === 1 && st.no === 0);
    const e = await vote("no", "anonOTHER22", "192.0.2.1");
    t("switch: new anon_id from same IP still blocked", e.duplicate === true && st.haha === 1 && st.no === 0);
    // A vote stored before the choice column existed cannot be switched.
    for (const [k, v] of st.dedup) if (v === "haha") st.dedup.set(k, null);
    const f = await vote("no", "anonSWITCH1", "192.0.2.1");
    t("switch: legacy vote (no stored choice) is left alone", f.duplicate === true && /before/.test(f.message) && st.haha === 1);
    const cs = fs.readFileSync(path.join(ROOT, "assets", "js", "voting-client.js"), "utf8");
    t("client: switch is server-only, never queued", /function changeBurp/.test(cs) && /changeFailed/.test(cs) && !/changeBurp[\s\S]{0,1600}KEY_DOESITBURP/.test(cs));
  }

  // /migrate: fixed D1 query count, shared dedup with /vote, no double votes.
  {
    const tmp = path.join(os.tmpdir(), "burp-votes-migrate.mjs");
    fs.copyFileSync(path.join(ROOT, "worker", "src", "index.js"), tmp);
    const W = await import(pathToFileURL(tmp).href);
    const mkDb = () => {
      const st = { calls: 0, dedup: new Set(), mig: new Set(), haha: 0, no: 0, wins: 0 };
      const stmt = (sql) => ({ sql, args: [], bind(...a) { this.args = a; return this; },
        async all() { st.calls++; return { results: this.args.map((d) => ({ id: 1 + (Number(d.slice(8)) || 0), strip_date: d })) }; },
        async run() { st.calls++; return { meta: { changes: 0 } }; } });
      const exec = (s) => {
        if (/INTO migrated_votes/.test(s.sql)) { const k = s.args[0] + s.args[1]; const c = st.mig.has(k) ? 0 : 1; st.mig.add(k); return c; }
        if (/INTO vote_dedup/.test(s.sql)) { const c = st.dedup.has(s.args[0]) ? 0 : 1; st.dedup.add(s.args[0]); return c; }
        if (/burp_haha = burp_haha/.test(s.sql)) st.haha++;
        if (/burp_no = burp_no/.test(s.sql)) st.no++;
        if (/wins = wins/.test(s.sql)) st.wins++;
        return 1;
      };
      return { st, env: { SALT: "migrate-test-salt-padded-to-32-chars-xx", TOTAL_STRIPS: "17699",
        DB: { prepare: stmt, batch: async (ss) => { st.calls++; return ss.map((s) => ({ meta: { changes: exec(s) } })); } } } };
    };
    const req = (body, ip) => ({ headers: { get: (h) => (h === "cf-connecting-ip" ? ip : null) }, json: async () => body });
    const items = [];
    for (let i = 1; i <= 150; i++) items.push({ kind: "burp", choice: "haha", strip_id: i });
    for (let i = 1; i <= 50; i++) items.push({ kind: "duel", winner: 1000 + i, loser: 2000 + i });
    const db = mkDb();
    const r1 = JSON.parse(await (await W.handleMigrate(req({ anon_id: "anonAAAA1", items }, "198.51.100.1"), db.env)).text());
    t("migrate: 200 items imported", r1.ok && r1.imported === 200);
    t("migrate: <=4 D1 calls for 200 items (free plan limit 50)", db.st.calls <= 4);
    const r2 = JSON.parse(await (await W.handleMigrate(req({ anon_id: "anonBBBB2", items }, "198.51.100.1"), db.env)).text());
    t("migrate: rotated anon_id from same IP imports nothing", r2.ok && r2.imported === 0 && db.st.haha === 150);
    const both = [{ kind: "burp", choice: "haha", strip_id: 7000 }, { kind: "burp", choice: "no", strip_id: 7000 }];
    const r3 = JSON.parse(await (await W.handleMigrate(req({ anon_id: "anonCCCC3", items: both }, "198.51.100.9"), db.env)).text());
    t("migrate: haha+no on same strip counts once", r3.imported === 1 && r3.rejected === 1 && db.st.no === 0);
    const dates = [{ kind: "burp", choice: "no", date: "2020-01-05" }, { kind: "burp", choice: "no", date: "2020-01-06" }];
    const before = db.st.calls;
    const r4 = JSON.parse(await (await W.handleMigrate(req({ anon_id: "anonDDDD4", items: dates }, "198.51.100.10"), db.env)).text());
    t("migrate: dates resolved in one query", r4.imported === 2 && db.st.calls - before <= 4);
    let threw = false;
    try { await W.signDuelToken({ SALT: "short" }, 1, 2, 9); } catch (e) { threw = /SALT/.test(e.message); }
    t("salt: short SALT refuses to sign duel tokens", threw);
  }

  // Load the REAL worker source as an ES module (copied to .mjs so Node does
  // not demand a package.json "type"). Exercises the actual deployed logic:
  // CORS allowlist, duel-token signing/expiry/replay-jti, salted IP dedup.
  {
    const tmp = path.join(os.tmpdir(), "burp-votes-under-test.mjs");
    fs.copyFileSync(path.join(ROOT, "worker", "src", "index.js"), tmp);
    const W = await import(pathToFileURL(tmp).href);
    const env0 = { SALT: "testsalt-padded-to-32-chars-minimum-xx", TOTAL_STRIPS: "17699" };
    const nowSec = Math.floor(Date.now() / 1000);

    // CORS origin allowlist
    t("cors: pages.dev origin allowed", W.resolveCorsOrigin("https://burp-votes-web.pages.dev", env0) === "https://burp-votes-web.pages.dev");
    t("cors: github.io origin allowed", W.resolveCorsOrigin("https://hasjamon.github.io", env0) === "https://hasjamon.github.io");
    t("cors: localhost with port allowed", W.resolveCorsOrigin("http://localhost:3000", env0) === "http://localhost:3000");
    t("cors: 127.0.0.1 with port allowed", W.resolveCorsOrigin("http://127.0.0.1:8080", env0) === "http://127.0.0.1:8080");
    t("cors: bare localhost allowed", W.resolveCorsOrigin("http://localhost", env0) === "http://localhost");
    t("cors: foreign origin rejected", W.resolveCorsOrigin("https://evil.example", env0) === null);
    t("cors: https localhost rejected (only http dev)", W.resolveCorsOrigin("https://localhost:3000", env0) === null);
    t("cors: missing origin rejected", W.resolveCorsOrigin(null, env0) === null && W.resolveCorsOrigin("", env0) === null);
    t("cors: ALLOWED_ORIGIN list overrides default", W.resolveCorsOrigin("https://a.example", { ALLOWED_ORIGIN: "https://a.example, https://b.example" }) === "https://a.example" && W.resolveCorsOrigin("https://burp-votes-web.pages.dev", { ALLOWED_ORIGIN: "https://a.example" }) === null);
    t("cors: ALLOWED_ORIGIN=* is explicit opt-in", W.resolveCorsOrigin("https://anything.example", { ALLOWED_ORIGIN: "*" }) === "https://anything.example");

    // Duel tokens: sign -> verify round trip, expiry, tamper, pair binding
    const token = await W.signDuelToken(env0, 5, 900, nowSec + 600);
    const v1 = await W.verifyDuelToken(env0, token, 5, 900, nowSec);
    t("duel: valid token verifies and yields jti", v1 && v1.ok === true && /^[0-9a-f]{16}$/.test(v1.jti));
    // verifyDuelToken signs/verifies exact (lo,hi) order; both handleDuel
    // call sites normalize with Math.min/max before calling, so a raw swap
    // must NOT verify.
    t("duel: unnormalized (idB,idA) fails (callers normalize to lo:hi)", (await W.verifyDuelToken(env0, token, 900, 5, nowSec)) === false);
    t("duel: different pair fails signature", (await W.verifyDuelToken(env0, token, 5, 901, nowSec)) === false);
    t("duel: wrong salt fails", (await W.verifyDuelToken({ SALT: "othersalt-padded-to-32-chars-minimum-xx" }, token, 5, 900, nowSec)) === false);
    const expired = await W.signDuelToken(env0, 5, 900, nowSec - 1);
    t("duel: expired token rejected", (await W.verifyDuelToken(env0, expired, 5, 900, nowSec)) === false);
    // Deterministic tamper: swap the second-to-last hex digit for a DIFFERENT
    // one (the old endsWith("a")?"b":"a" trick was a no-op when the token
    // already ended in that digit, making this test flaky).
    const HEX = "0123456789abcdef";
    const tpos = token.length - 2;
    const trepl = HEX[(HEX.indexOf(token[tpos]) + 1) % 16];
    t("duel: tampered signature rejected", (await W.verifyDuelToken(env0, token.slice(0, tpos) + trepl + token.slice(tpos + 1), 5, 900, nowSec)) === false);
    const parts = token.split(".");
    t("duel: token without jti part rejected", (await W.verifyDuelToken(env0, parts[0] + "." + parts[1], 5, 900, nowSec)) === false);
    t("duel: malformed jti rejected", (await W.verifyDuelToken(env0, parts[0] + "." + parts[1] + ".nope", 5, 900, nowSec)) === false);
    t("duel: empty/missing token rejected", (await W.verifyDuelToken(env0, "", 5, 900, nowSec)) === false && (await W.verifyDuelToken(env0, undefined, 5, 900, nowSec)) === false);
    const token2 = await W.signDuelToken(env0, 5, 900, nowSec + 600);
    t("duel: jti is unique per signing (replay would collide)", token2 !== token && token2.split(".")[2] !== parts[2]);

    // IP-salted dedup keys: privacy-preserving, per-IP, salt-bound
    const ipA = "203.0.113.7", ipB = "198.51.100.9";
    const key = (salt, ident, strip) => W.sha256Hex(salt + "|i:" + ident + "|" + strip);
    const k1 = await key(env0.SALT, ipA, 42);
    t("dedup: key is 64-hex sha256", /^[0-9a-f]{64}$/.test(k1));
    t("dedup: deterministic for same salt+ip+strip", (await key(env0.SALT, ipA, 42)) === k1);
    t("dedup: different IP -> different key (per-user limit holds)", (await key(env0.SALT, ipB, 42)) !== k1);
    t("dedup: different strip -> different key", (await key(env0.SALT, ipA, 43)) !== k1);
    t("dedup: different salt -> different key", (await key("othersalt-padded-to-32-chars-minimum-xx", ipA, 42)) !== k1);
    t("dedup: raw IP never appears in the key", k1.indexOf(ipA) === -1);

    // quota classifier still maps D1 quota messages to the 503 path
    t("quota: D1 usage message classified", W.isQuotaError(new Error("D1_USAGE_LIMIT exceeded")) && !W.isQuotaError(new Error("syntax error near SELECT")));

    // Quota-failure dedup release: when D1's daily write quota runs out
    // BETWEEN the dedup claim and the counter update, the claimed keys must
    // be released (best-effort DELETE) so the client's queued retry after the
    // 00:00 UTC reset is not answered "duplicate" and silently dropped.
    {
      let batchCalls = 0, releasedSql = null, releasedArgs = null;
      const quotaErr = () => new Error("D1_ERROR: Your account has exceeded D1's free tier daily row write limit.");
      const fakeDb = {
        prepare: (sql) => ({
          bind: (...a) => ({
            all: async () => ({ results: [
              { id: 5, strip_date: "2020-01-05", elo: 1500, wins: 0, losses: 0 },
              { id: 9, strip_date: "2020-02-06", elo: 1500, wins: 0, losses: 0 },
            ] }),
            run: async () => { releasedSql = sql; releasedArgs = a; return { success: true }; },
            first: async () => null,
          }),
        }),
        batch: async () => {
          batchCalls++;
          if (batchCalls === 1) return [{ meta: { changes: 1 } }, { meta: { changes: 1 } }, { meta: { changes: 1 } }]; // claim ok
          throw quotaErr(); // the Elo CAS batch dies on quota
        },
      };
      const req = { headers: { get: (h) => (h === "cf-connecting-ip" ? "203.0.113.7" : null) } };
      const resp = await W.applyDuel({ SALT: "testsalt-padded-to-32-chars-minimum-xx", DB: fakeDb }, req, {}, { ok: true, value: 5 }, { ok: true, value: 9 }, nowSec, "jti0000000000aa");
      const data = await resp.json();
      t("quota: duel write failure -> 503 DAILY_QUOTA_REACHED", resp.status === 503 && data.code === "DAILY_QUOTA_REACHED");
      t("quota: claimed dedup keys released on write failure", !!releasedSql && /^DELETE FROM vote_dedup WHERE dedup_key IN/.test(releasedSql) && releasedArgs.length === 3);
      t("quota: release never rethrows (best effort)", resp.status === 503);
    }
  }

  // ------------------------------------------------ GET /health endpoint tests
  // Exercises the REAL handleHealth export with a mocked D1 binding:
  // connected -> 200 {ok:true, db:"connected", quotaRemaining}, down -> 503.
  {
    const tmp = path.join(os.tmpdir(), "burp-votes-health.mjs");
    fs.copyFileSync(path.join(ROOT, "worker", "src", "index.js"), tmp);
    const W = await import(pathToFileURL(tmp).href);
    const mkEnv = (dbPrepare) => ({ DB: { prepare: dbPrepare }, TOTAL_STRIPS: "17699", SALT: "health-test-salt-padded-to-32-chars-minimum-xx" });
    // handleHealth logs structured errors on DB failure; keep test output clean.
    const realErr = console.error;
    console.error = () => {};

    const okRes = await W.handleHealth(mkEnv(() => ({ first: async () => ({ ok: 1 }) })));
    const okBody = JSON.parse(await okRes.text());
    t("health: 200 when D1 answers SELECT 1", okRes.status === 200);
    t("health: ok=true + db=connected", okBody.ok === true && okBody.db === "connected");
    t("health: reports quotaRemaining field", Object.prototype.hasOwnProperty.call(okBody, "quotaRemaining"));
    t("health: leaks no secrets", okBody.SALT === undefined && JSON.stringify(okBody).indexOf("health-test-salt-padded-to-32-chars-minimum-xx") === -1);

    const badRes = await W.handleHealth(mkEnv(() => ({ first: async () => { throw new Error("D1 unavailable"); } })));
    const badBody = JSON.parse(await badRes.text());
    t("health: 503 + ok=false + db=error when D1 fails", badRes.status === 503 && badBody.ok === false && badBody.db === "error");
    console.error = realErr;
  }

  // ------------------------------------------------ deploy-config sanity
  {
    const wr = fs.readFileSync(path.join(ROOT, "worker", "wrangler.toml"), "utf8");
    t("wrangler.toml enables observability with full head sampling", /\[observability\]/.test(wr) && /enabled\s*=\s*true/.test(wr) && /head_sampling_rate\s*=\s*1/.test(wr));
    t("wrangler.toml no longer ships wildcard CORS", !/^\s*ALLOWED_ORIGIN\s*=\s*"\*"/m.test(wr));
    for (const rel of ["_headers", path.join("archive", "_headers")]) {
      const p = path.join(ROOT, rel);
      if (!fs.existsSync(p)) { t(rel + " exists", false); continue; }
      // Normalize CRLF so the pattern holds regardless of checkout line endings.
      const h = fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");
      t(rel + ": png immutable", /png\n\s+Cache-Control: public, max-age=31536000, immutable/.test(h));
      t(rel + ": html short-cache + revalidate", /html\n\s+Cache-Control: public, max-age=300, must-revalidate/.test(h));
      t(rel + ": js short-cache + revalidate", /js\n\s+Cache-Control: public, max-age=300, must-revalidate/.test(h));
    }
    t("_headers mirror is byte-identical to the root copy",
      fs.readFileSync(path.join(ROOT, "_headers"), "utf8") === fs.readFileSync(path.join(ROOT, "archive", "_headers"), "utf8"));
  }

  // ------------------------------------------------ CAS Elo contention retry
  // Exercises the REAL exported applyDuel against a mock D1: a concurrent
  // duel colliding with our compare-and-swap (meta.changes === 0) must make
  // the worker re-read the freshest Elo rows and retry, bounded — not drop
  // the rating update, not throw.
  {
    const tmp = path.join(os.tmpdir(), "burp-votes-cas.mjs");
    fs.copyFileSync(path.join(ROOT, "worker", "src", "index.js"), tmp);
    const W = await import(pathToFileURL(tmp).href);
    const mkReq = () => ({ headers: { get: (h) => (h === "cf-connecting-ip" ? "203.0.113.7" : null) } });
    const pairRows = (wElo) => [
      { id: 10, strip_date: "2020-01-10", elo: wElo, wins: 5, losses: 2 },
      { id: 20, strip_date: "2020-01-11", elo: 1000, wins: 3, losses: 4 },
    ];
    const mkDb = (readsFn, casFn) => {
      const state = { reads: 0, casBatches: 0, claimBatches: 0 };
      const stmt = (sql) => ({ sql, bind() { return this; }, all: async () => { state.reads++; return { results: readsFn(state.reads) }; }, run: async () => ({}) });
      return {
        state,
        env: {
          SALT: "cas-test-salt-padded-to-32-chars-minimum-xx", TOTAL_STRIPS: "17699",
          DB: {
            prepare: (sql) => stmt(sql),
            batch: async (stmts) => {
              if (stmts.some((s) => /INSERT OR IGNORE INTO vote_dedup/.test(s.sql))) {
                state.claimBatches++;
                return stmts.map(() => ({ meta: { changes: 1 } }));
              }
              state.casBatches++;
              return casFn(state.casBatches);
            },
          },
        },
      };
    };
    const nowSec = Math.floor(Date.now() / 1000);
    const expectedWin = (ra, rb) => Math.round(ra + 32 * (1 - 1 / (1 + Math.pow(10, (rb - ra) / 400))));
    const HIT = () => [{ meta: { changes: 1 } }, { meta: { changes: 1 } }];
    const MISS = () => [{ meta: { changes: 0 } }, { meta: { changes: 1 } }];

    // Clean path: no collision, single attempt, correct K=32 math.
    {
      const db = mkDb(() => pairRows(1000), () => HIT());
      const res = await W.applyDuel(db.env, mkReq(), {}, { value: 10 }, { value: 20 }, nowSec, null);
      const body = JSON.parse(await res.text());
      t("cas: clean duel lands in one batch", res.status === 200 && body.ok === true && db.state.casBatches === 1 && db.state.reads === 1);
      t("cas: equal ratings split the K=32 swing", body.winner.elo === expectedWin(1000, 1000) && body.winner.elo === 1016 && body.loser.elo === 984);
      t("cas: wins/losses increment atomically in the response", body.winner.wins === 6 && body.loser.losses === 5);
    }

    // Collision on attempt 1: worker must re-read the fresh ratings and retry.
    {
      const db = mkDb((n) => pairRows(n === 1 ? 1000 : 1032), (n) => (n === 1 ? MISS() : HIT()));
      const res = await W.applyDuel(db.env, mkReq(), {}, { value: 10 }, { value: 20 }, nowSec, null);
      const body = JSON.parse(await res.text());
      t("cas: collision reloads latest Elo and retries", res.status === 200 && body.ok === true && db.state.casBatches === 2 && db.state.reads === 2);
      t("cas: retried duel computes from the FRESH ratings", body.winner.elo === expectedWin(1032, 1000));
      t("cas: dedup claimed exactly once across retries", db.state.claimBatches === 1);
    }

    // Persistent collision: bounded attempts, then a clean 409 CONFLICT_ELO.
    {
      const db = mkDb(() => pairRows(1000), () => MISS());
      const res = await W.applyDuel(db.env, mkReq(), {}, { value: 10 }, { value: 20 }, nowSec, null);
      const body = JSON.parse(await res.text());
      t("cas: persistent collision gives up with 409 CONFLICT_ELO", res.status === 409 && body.ok === false && body.code === "CONFLICT_ELO");
      t("cas: retry loop is bounded at CAS_MAX_ATTEMPTS", db.state.casBatches === 4 && db.state.reads === 4 && db.state.claimBatches === 1);
    }
  }

  // ------------------------------------------------ Cloudflare Pages file-ceiling guard
  // A Pages deployment holds at most 20,000 files. Warn past 19,500, fail past 20,000.
  {
    const { execFileSync } = require("child_process");
    let count = -1;
    try {
      // Deployable set = tracked files + untracked non-ignored files, i.e. what
      // a `wrangler pages deploy .` / Pages build from this tree would upload.
      const tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" });
      const untracked = execFileSync("git", ["ls-files", "--others", "--exclude-standard"], { cwd: ROOT, encoding: "utf8" });
      count = tracked.split("\n").filter(Boolean).length + untracked.split("\n").filter(Boolean).length;
    } catch (e) {
      // Not a git checkout (or git unavailable): fall back to a filesystem walk
      // skipping known non-deployable directories.
      const SKIP = new Set([".git", "node_modules", "__pycache__", ".pytest_cache", ".wrangler"]);
      count = 0;
      (function walk(dir) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          if (SKIP.has(ent.name)) continue;
          const p = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(p); else count++;
        }
      })(ROOT);
    }
    const CEILING = 20000, WARN = 19500;
    if (count > WARN) console.warn(`  warning: ${count} deployable files — Cloudflare Pages ceiling is ${CEILING}`);
    t(`deployable file count stays under the Pages ceiling (${count} <= ${CEILING})`, count <= CEILING);
  }

  // ------------------------------------------------ Behind the Burps page & static link audit
  // The page added in 82a8172 must exist, link cleanly both directions, keep
  // its footer Copyright & Takedown link, and no page may still reference the
  // removed "Attribution & sources" section.
  {
    const behindPath = path.join(ROOT, "archive", "behind-the-burps.html");
    t("behind-the-burps.html exists in archive/", fs.existsSync(behindPath));
    const behind = fs.existsSync(behindPath) ? fs.readFileSync(behindPath, "utf8") : "";
    t("behind: footer keeps the Copyright & Takedown link", /<footer[\s\S]*?copyright\.html[\s\S]*?<\/footer>/.test(behind));
    t("behind: links to index/burp/privacy/copyright",
      ["index.html", "burp.html", "privacy.html", "copyright.html"].every((f) => behind.includes('href="' + f + '"')));
    t("behind: HasJamOn Shorts-separation link present", /https:\/\/www\.youtube\.com\/@HasJamOn/.test(behind));
    // The transparency <details> toggle was removed in the 2026-12-06 copy
    // simplification; assert it stays out so it is not reintroduced by accident.
    t("behind: transparency toggle removed (no <details> cards)", !/<details>/i.test(behind));
    t("behind: no em dashes in page copy", !/&mdash;|\u2014/.test(behind));
    // Every internal relative href must resolve to a real file next to the page
    // (pure-HTML page: no <img>/asset refs at all, so there is no CLS risk).
    const relLinks = [...behind.matchAll(/href="([^"]+)"/g)].map((m) => m[1]).filter((h) => !/^(https?:|mailto:|#)/.test(h));
    const broken = relLinks.filter((h) => !fs.existsSync(path.join(ROOT, "archive", h)));
    t("behind: every relative link resolves inside archive/", broken.length === 0);
    if (broken.length) console.error("  broken behind-page links: " + broken.join(", "));
    t("behind: no <img> tags (nothing to layout-shift)", !/<img\b/i.test(behind));
    // Every primary page must link to it (nav and/or footer).
    for (const f of ["index.html", "burp.html", "privacy.html", "copyright.html"]) {
      const src = fs.readFileSync(path.join(ROOT, "archive", f), "utf8");
      t(f + " links to behind-the-burps.html", src.includes("behind-the-burps.html"));
    }
    // Month pages use the ../ prefix and it must resolve.
    const monthSample = fs.readFileSync(path.join(ROOT, "archive", "2026", "2026-01.html"), "utf8");
    t("month page links ../behind-the-burps.html", monthSample.includes('href="../behind-the-burps.html"') &&
      fs.existsSync(path.join(ROOT, "archive", "behind-the-burps.html")));
    // No stale references to the removed "Attribution & sources" section.
    let stale = 0;
    for (const f of fs.readdirSync(path.join(ROOT, "archive"))) {
      if (!f.endsWith(".html")) continue;
      if (/attribution/i.test(fs.readFileSync(path.join(ROOT, "archive", f), "utf8"))) stale++;
    }
    for (const f of ["index.html", "copyright.html"]) {
      const p = path.join(ROOT, f);
      if (fs.existsSync(p) && /attribution/i.test(fs.readFileSync(p, "utf8"))) stale++;
    }
    t("no stale 'Attribution & sources' references in any HTML", stale === 0);
  }

  // ------------------------------------------------ site-wide light/dark theme
  // One shared theme (assets/css/theme.css + assets/js/theme.js) on every
  // page: header toggle button injected at the same spot everywhere, choice
  // persisted under "burpTheme", no-flash script in <head>, and burp.html no
  // longer carries its own private dark-mode button/key handling.
  {
    t("theme assets exist",
      fs.existsSync(path.join(ROOT, "assets", "css", "theme.css")) &&
      fs.existsSync(path.join(ROOT, "assets", "js", "theme.js")));
    const themeJs = fs.readFileSync(path.join(ROOT, "assets", "js", "theme.js"), "utf8");
    t("theme.js persists under burpTheme and migrates burpDark.v1",
      themeJs.includes('"burpTheme"') && themeJs.includes("burpDark.v1"));
    t("theme.js keeps the d-key shortcut",
      /e\.key !== "d" && e\.key !== "D"/.test(themeJs));
    // every archive page (any depth) references both theme assets with the
    // right relative prefix, plus the no-flash head snippet
    let unthemed = 0, badPrefix = 0;
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { walk(p); continue; }
        if (!e.name.endsWith(".html")) continue;
        const src = fs.readFileSync(p, "utf8");
        const depth = path.relative(path.join(ROOT, "archive"), dir).split(path.sep).filter(Boolean).length;
        const prefix = "../".repeat(depth + 1);
        if (!src.includes('assets/js/theme.js') || !src.includes('assets/css/theme.css') ||
            !src.includes("burpTheme") || !src.includes('document.documentElement.classList.add("dark")')) { unthemed++; continue; }
        if (!src.includes('href="' + prefix + 'assets/css/theme.css"') ||
            !src.includes('src="' + prefix + 'assets/js/theme.js"')) { badPrefix++; continue; }
      }
    };
    walk(path.join(ROOT, "archive"));
    t("every archive page carries the shared theme (assets + no-flash script)", unthemed === 0,
      unthemed + " page(s) missing theme" + (unthemed ? ", first: " + unthemed : ""));
    t("theme asset paths are correct per page depth", badPrefix === 0);
    // burp.html: private dark-mode controls are gone, palette moved to html.dark
    const burp = fs.readFileSync(path.join(ROOT, "archive", "burp.html"), "utf8");
    t("burp.html has no private dark-mode button or writer", !/id="dark"/.test(burp) &&
      !/\$\("dark"\)/.test(burp) && !burp.includes('localStorage.setItem("burpDark.v1"'));
    t("burp.html dark palette keys off html.dark", /html\.dark \{/.test(burp));
    // the behind page stays pure-HTML-safe: theme <link>/<script> are not <img>
    t("theme injection kept behind page img-free", !/<img\b/i.test(
      fs.readFileSync(path.join(ROOT, "archive", "behind-the-burps.html"), "utf8")));
  }

  // ------------------------------------------------ client <-> worker endpoint parity
  // Every path voting-client.js calls must exist as a Worker route, and the
  // Worker's error vocabulary (409/429/503 + codes) must be handled client-side.
  {
    const wk = fs.readFileSync(path.join(ROOT, "worker", "src", "index.js"), "utf8");
    for (const r of ["/vote", "/duel", "/duel-pair", "/leaderboard", "/health", "/migrate", "/voted"]) {
      t("worker routes " + r, wk.includes('"' + r + '"'));
    }
    t("worker routes /month/{ym}", /path\.startsWith\("\/month\/"\)/.test(wk));
    t("worker routes /votes/{date}", /path\.startsWith\("\/votes\/"\)/.test(wk));
    t("client posts /vote", /post\("\/vote"/.test(clientSrc));
    t("client posts /duel", /post\("\/duel"/.test(clientSrc));
    t("client posts /migrate", /post\("\/migrate"/.test(clientSrc));
    t("client gets /duel-pair", /API \+ "\/duel-pair"/.test(clientSrc));
    t("client gets /month/{ym}", /API \+ "\/month\/"/.test(clientSrc));
    t("client gets /leaderboard", /API \+ "\/leaderboard/.test(clientSrc));
    // Shared widget core: one implementation drives every "Does it burp?"
    // surface (month pages bind at boot; burp.html drives the same flow).
    t("client ships the shared widget core", /bindBurpWidgets/.test(clientSrc) && /paintBurp/.test(clientSrc) && /voteBurp/.test(clientSrc));
    t("canonical tally wording names both options", /"Haha " \+ h \+ " \\u00B7 No "/.test(clientSrc));
    // Error-handling parity: worker emits 409/429/503 + coded errors; the
    // client tolerates all of them without breaking the queue.
    t("worker emits 409/429/503", /\b409\b/.test(wk) && /\b429\b/.test(wk) && /\b503\b/.test(wk));
    t("client handles 429/503 + coded errors", /r\.status === 429 \|\| r\.status === 503 \|\| \(r\.data && r\.data\.code\)/.test(clientSrc));
    t("worker INVALID_DUEL_TOKEN matches client legacy-drop path", /INVALID_DUEL_TOKEN/.test(wk) && /INVALID_DUEL_TOKEN/.test(clientSrc));
    // Duel payload field parity.
    t("duel payload fields match (winner/loser ids+dates+token)",
      /winner_id[\s\S]*?loser_id[\s\S]*?duel_token/.test(clientSrc) &&
      /winner_id/.test(wk) && /loser_id/.test(wk) && /duel_token/.test(wk));
    // Vote payload field parity.
    t("vote payload fields match (strip_id+choice)",
      /strip_id: entry\.p\.date[\s\S]*?choice: entry\.p\.choice/.test(clientSrc) &&
      /strip_id/.test(wk) && /choice/.test(wk));
  }

  // ------------------------------------------------ leaderboard display parity
  // The Worker serializes a board as {ok, type, board:[...]}. The page that
  // renders it must read that same field: an earlier generator read
  // d.rows/d.items, so both boards silently rendered empty forever (and the
  // `|| "no votes yet"` fallback was dead code, since [].map() is truthy).
  {
    const wk = fs.readFileSync(path.join(ROOT, "worker", "src", "index.js"), "utf8");
    const gen = fs.readFileSync(path.join(ROOT, "build_burp_page.py"), "utf8");
    const page = fs.readFileSync(path.join(ROOT, "archive", "burp.html"), "utf8");
    const monthSrc = fs.readFileSync(path.join(ROOT, "archive", "2000", "2000-11.html"), "utf8");
    t("worker leaderboard returns board[]", /board: results\.map\(\(r\) => stripView\(r, env\)\)/.test(wk));
    t("worker boards tie-break deterministically",
      /ORDER BY burp_votes DESC, strip_date ASC/.test(wk) &&
      /ORDER BY elo DESC, wins DESC, strip_date ASC/.test(wk));
    t("page reads d.board (not rows/items)",
      /d\.board \|\| d\.rows \|\| d\.items/.test(gen) &&
      /d\.board \|\| d\.rows \|\| d\.items/.test(page));
    t("page renders empty + unavailable states",
      /no Hahas yet/.test(page) && /no Nos yet/.test(page) &&
      /no duels yet/.test(page) && /leaderboard unavailable/.test(page));
    // Board split: total-votes ranked activity, not opinion; the two boards
    // rank by haha/no with a date tie-break, and rows deep-link to the
    // strip's month-page anchor (#YYYY-MM-DD).
    t("burp boards split into Most Hahas / Most Nos",
      /Most Hahas/.test(page) && /Most Nos/.test(page) && !/Top burp votes/.test(page) &&
      /byCount\("haha"\)/.test(page) && /byCount\("no"\)/.test(page));
    t("board rows link to month-page strip anchors",
      /boardRow/.test(page) && /\.html#' \+ d/.test(page) && /<div class="strip" id="/.test(monthSrc));
    // The href must name the MONTH file (YYYY-MM.html), not the strip date:
    // an earlier build emitted YYYY-MM-DD.html for every row -> 404 board.
    // Lock the pattern, then resolve real dates against the filesystem.
    t("board href builds YYYY/YYYY-MM.html#YYYY-MM-DD",
      /d\.slice\(0, 4\) \+ "\/" \+ d\.slice\(0, 7\) \+ '\.html#'/.test(page));
    {
      const months = [];
      for (const y of fs.readdirSync(path.join(ROOT, "archive")).filter((n) => /^\d{4}$/.test(n))) {
        for (const f of fs.readdirSync(path.join(ROOT, "archive", y)).filter((n) => /^\d{4}-\d{2}\.html$/.test(n))) {
          months.push(y + "/" + f.replace(".html", ""));
        }
      }
      t("archive has month pages to link to", months.length > 500);
      // every month page must carry anchors in the exact id the board uses
      const spot = months.filter((_, i) => i % 97 === 0); // ~6 pages, cheap
      t("month pages carry #YYYY-MM-DD anchors", spot.every((m) => {
        const ym = m.split("/")[1];
        const html = fs.readFileSync(path.join(ROOT, "archive", m + ".html"), "utf8");
        const days = (html.match(/id="(\d{4}-\d{2}-\d{2})"/g) || []);
        return days.length > 0 && days.every((a) => a.startsWith('id="' + ym + "-"));
      }));
    }
    t("migrate counts votes, not statements", /applied\+\+/.test(wk) && !/applied = applyStmts\.length/.test(wk));
    t("board/duel SQL selects haha+no columns",
      (wk.match(/SELECT id, strip_date, burp_haha, burp_no, burp_votes/g) || []).length >= 4);
    t("pair card reads stripView haha/no names",
      /s\.haha !== undefined \? s\.haha : s\.burp_haha/.test(gen) &&
      /s\.haha !== undefined \? s\.haha : s\.burp_haha/.test(page));
  }

  // ------------------------------------------------ leaderboard SQL runtime lock
  // Run the REAL handlers against a recording mock and assert the SQL they
  // issue carries burp_haha/burp_no: a missing column serializes as an
  // omitted JSON key, and the page then shows "0 Haha / 0 No" for every row
  // (the bug this lock exists for).
  {
    const tmp = path.join(os.tmpdir(), "burp-votes-under-test.mjs");
    fs.copyFileSync(path.join(ROOT, "worker", "src", "index.js"), tmp);
    const W = await import(pathToFileURL(tmp).href);
    const sqlSeen = [];
    const stmt = { all: async () => ({ results: [] }), first: async () => null, run: async () => ({ meta: { changes: 1 } }) };
    stmt.bind = () => stmt;
    const mockEnv = {
      SALT: "testsalt-padded-to-32-chars-minimum-xx", TOTAL_STRIPS: "17699",
      DB: { prepare: (sql) => { sqlSeen.push(sql); return stmt; } },
    };
    if (!globalThis.caches) globalThis.caches = { default: { match: async () => null, put: async () => {} } };
    const r1 = new Request("https://burp-votes.example/leaderboard?type=burp");
    await W.handleLeaderboard(r1, mockEnv, new URL(r1.url));
    const r2 = new Request("https://burp-votes.example/leaderboard?type=elo");
    await W.handleLeaderboard(r2, mockEnv, new URL(r2.url));
    await W.handleDuelPair(mockEnv);
    const lb = sqlSeen.filter((s) => /LIMIT 50/.test(s));
    t("handler SQL: both boards select burp_haha+burp_no",
      lb.length === 2 && lb.every((s) => /burp_haha/.test(s) && /burp_no/.test(s)));
    const dp = sqlSeen.filter((s) => /FROM strips WHERE status != 'pruned'/.test(s));
    t("handler SQL: duel-pair selects burp_haha+burp_no",
      dp.length >= 2 && dp.every((s) => /burp_haha/.test(s) && /burp_no/.test(s)));
  }

  // ------------------------------------------------ vote events carry context
  // vote-breakdown.js optimistically re-buckets a strip from the burp:voted
  // payload, so the detail must carry the strip date and the server's counts.
  {
    const sb = makeSandbox({ fetch: () => ({ status: 200, data: { ok: true, strip: { date: "2000-11-19", haha: 3, no: 1 } } }) });
    const seen = [];
    sb.win.addEventListener("burp:voted", (e) => seen.push(e.detail));
    await sb.win.BurpSync.voteBurp("2000-11-19", "haha");
    t("burp:voted detail carries date + server counts",
      seen.length === 1 && seen[0].date === "2000-11-19" && seen[0].haha === 3 && seen[0].no === 1 && seen[0].choice === "haha");
  }
  {
    // A confirmed matchup vote moves Elo, not the burp tallies, but the
    // breakdown bar still re-syncs: the client must announce it.
    const sb = makeSandbox({ fetch: () => ({ status: 200, data: { ok: true } }) });
    const seen = [];
    sb.win.addEventListener("burpsync:duel-voted", (e) => seen.push(e.detail));
    await sb.win.BurpSync.duel({ id: 7, date: "1982-06-12" }, { id: 9, date: "2001-03-05" }, "tok");
    t("confirmed duel emits burpsync:duel-voted", seen.length === 1 && seen[0].winner === "1982-06-12");
  }
  {
    const sb = makeSandbox({ fetch: () => ({ status: 200, data: { ok: true, duplicate: true, message: "already" } }) });
    const seen = [];
    sb.win.addEventListener("burpsync:duel-voted", (e) => seen.push(e.detail));
    await sb.win.BurpSync.duel({ id: 7, date: "1982-06-12" }, { id: 9, date: "2001-03-05" }, "tok");
    t("duplicate duel does not announce a vote", seen.length === 0);
  }

  // ------------------------------------------------ footer Vote Breakdown Bar
  // vote-breakdown.js boots on DOMContentLoaded (here: readyState "complete",
  // so immediately), fetches /stats once, and repaints on the vote events.
  function makeVBSandbox(opts) {
    const sb = makeSandbox(opts);
    const vbSrc = fs.readFileSync(path.join(ROOT, "assets", "js", "vote-breakdown.js"), "utf8");
    vm.runInNewContext(vbSrc, sb.win, { filename: "vote-breakdown.js" });
    return sb;
  }
  function vbContainer() { return { innerHTML: "", attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } }; }
  function statsCalls(sb) { return sb.calls.filter((c) => /\/stats$/.test(c.url)); }
  {
    const c = vbContainer();
    const sb = makeVBSandbox({ container: c, fetch: (rec) => (/\/stats$/.test(rec.url)
      ? { status: 200, data: { ok: true, breakdown: { total: 100, haha_wins: 10, no_wins: 5, unvoted: 83, tied: 2 } } }
      : { status: 200, data: { ok: true } }) });
    await tick();
    t("bar renders segments + legend from /stats",
      /vb-haha/.test(c.innerHTML) && /vb-no/.test(c.innerHTML) && /vb-none/.test(c.innerHTML) &&
      /More Hahas <strong>10<\/strong> \(10\.0%\)/.test(c.innerHTML) && /Unvoted <strong>83<\/strong>/.test(c.innerHTML));
    t("tied strips reported so segments + tied = total", /2 tied/.test(c.innerHTML));
    t("bar fetched exactly once at boot", statsCalls(sb).length === 1);
  }
  {
    // Optimistic re-bucket: a Haha vote on a never-voted strip moves one strip
    // from "unvoted" to "more Hahas" before the server re-sync lands.
    // Two-phase sandbox: first /stats succeeds, later ones reject so the
    // optimistic repaint is what remains on screen.
    const c = vbContainer();
    let n = 0;
    const sb = makeVBSandbox({ container: c, fetch: (rec) => (/\/stats$/.test(rec.url) && ++n === 1
      ? { status: 200, data: { ok: true, breakdown: { total: 100, haha_wins: 0, no_wins: 0, unvoted: 99, tied: 1 } } }
      : "REJECT") });
    await tick();
    sb.win.dispatchEvent(new sb.win.CustomEvent("burp:voted", { detail: { date: "2000-11-19", choice: "haha", haha: 1, no: 0, duplicate: false } }));
    await tick();
    t("optimistic re-bucket: unvoted strip moves to more-Hahas",
      /More Hahas <strong>1<\/strong>/.test(c.innerHTML) && /Unvoted <strong>98<\/strong>/.test(c.innerHTML));
  }
  {
    const c = vbContainer();
    const sb = makeVBSandbox({ container: c, fetch: () => "REJECT" });
    await tick();
    t("unreachable backend degrades to a muted note", /unavailable right now/.test(c.innerHTML));
  }
  {
    const c = vbContainer();
    makeVBSandbox({ container: c, fetch: (rec) => (/\/stats$/.test(rec.url)
      ? { status: 200, data: { ok: true, breakdown: { total: 0, haha_wins: 0, no_wins: 0, unvoted: 0, tied: 0 } } }
      : { status: 200, data: { ok: true } }) });
    await tick();
    t("empty dataset renders an explicit empty state", /no strips counted yet/.test(c.innerHTML));
  }
  {
    // duel votes re-sync the bar (shared counters may have moved elsewhere)
    const c = vbContainer();
    const sb = makeVBSandbox({ container: c, fetch: (rec) => (/\/stats$/.test(rec.url)
      ? { status: 200, data: { ok: true, breakdown: { total: 10, haha_wins: 1, no_wins: 1, unvoted: 7, tied: 1 } } }
      : { status: 200, data: { ok: true } }) });
    await tick();
    sb.win.dispatchEvent(new sb.win.CustomEvent("burpsync:duel-voted", { detail: { winner: "1982-06-12" } }));
    await tick();
    t("duel vote triggers a /stats re-sync", statsCalls(sb).length >= 2);
  }

  // ------------------------------------------------ /stats backend
  {
    const wkSrc = fs.readFileSync(path.join(ROOT, "worker", "src", "index.js"), "utf8");
    t("worker routes GET /stats", /path === "\/stats" && request\.method === "GET"/.test(wkSrc));
    t("worker /stats never browser-caches (no-store)", /"cache-control": "no-store"/.test(wkSrc));
    const schema = fs.readFileSync(path.join(ROOT, "worker", "schema.sql"), "utf8");
    t("schema keeps breakdown counters in triggers",
      /CREATE TRIGGER IF NOT EXISTS burp_breakdown_ins/.test(schema) &&
      /AFTER UPDATE OF burp_haha, burp_no/.test(schema) &&
      /CREATE TRIGGER IF NOT EXISTS burp_breakdown_del/.test(schema));
    t("schema backfills the singleton row once",
      /INSERT OR IGNORE INTO vote_breakdown/.test(schema) && /FROM strips/.test(schema));

    const tmp = path.join(os.tmpdir(), "wk_stats_" + Date.now() + ".mjs");
    fs.copyFileSync(path.join(ROOT, "worker", "src", "index.js"), tmp);
    const W = await import(pathToFileURL(tmp).href);
    const row = { id: 1, haha_wins: 12, no_wins: 3, unvoted: 17680, tied: 4, total: 17699, updated_at: 5 };
    // fresh database: first SELECT finds nothing -> self-heal creates+backfills
    let first = true;
    const sqlSeen = [];
    const mkStmt = (responder) => { const s = { all: responder, first: async () => null, run: async () => ({}) }; s.bind = () => s; return s; };
    const envHeal = { DB: { prepare: (sql) => { sqlSeen.push(sql); return mkStmt(async () => ({ results: first ? (first = false, []) : [row] })); } } };
    const resHeal = await W.handleStats(envHeal);
    const healed = await resHeal.json();
    t("handleStats self-heals a missing table/row",
      healed.ok === true && healed.breakdown.haha_wins === 12 &&
      sqlSeen.some((s) => /CREATE TABLE IF NOT EXISTS vote_breakdown/.test(s)) &&
      sqlSeen.some((s) => /INSERT OR IGNORE INTO vote_breakdown/.test(s)));
    t("handleStats answer is never browser-cached", resHeal.headers.get("cache-control") === "no-store");
    const sqlSeen2 = [];
    const env = { DB: { prepare: (sql) => { sqlSeen2.push(sql); return mkStmt(async () => ({ results: [row] })); } } };
    const res = await W.handleStats(env);
    const body = await res.json();
    t("handleStats returns the breakdown row",
      body.ok === true && body.breakdown.total === 17699 && body.breakdown.tied === 4);
    t("handleStats is a single-row read (no full scan)",
      sqlSeen2.length === 1 && /FROM vote_breakdown/.test(sqlSeen2[0]) && !/FROM strips/.test(sqlSeen2[0]));
  }

  console.log(`voting client tests: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("test harness error:", e); process.exit(1); });
