// scripts/test_leaderboard_e2e.js - end-to-end leaderboard check.
// Runs the REAL Worker fetch() handler against a REAL SQLite database
// (node:sqlite) using the shipped schema: votes in, board out, no mocks of
// the SQL layer. Catches column-name drift, ordering drift and dedup drift
// that mock-based tests cannot.
"use strict";
const fs = require("fs");
const os = require("os");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { pathToFileURL } = require("url");

const ROOT = path.resolve(__dirname, "..");
let pass = 0, fail = 0;
const t = (name, cond) => { if (cond) pass++; else { fail++; console.error("FAIL: " + name); } };

// --- D1 shim over node:sqlite (prepare/bind/all/first/run/batch) ----------
function makeDb(file) {
  const db = new DatabaseSync(file);
  class Stmt {
    constructor(sql) { this.sql = sql; this.v = []; }
    bind(...vals) { this.v = vals; return this; }
    async all() { return { results: db.prepare(this.sql).all(...this.v) }; }
    async first() { const r = db.prepare(this.sql).get(...this.v); return r === undefined ? null : r; }
    async run() { const r = db.prepare(this.sql).run(...this.v); return { meta: { changes: Number(r.changes) } }; }
  }
  return {
    prepare: (sql) => new Stmt(sql),
    batch: async (stmts) => { const out = []; for (const s of stmts) out.push(await s.run()); return out; },
    _db: db,
  };
}

(async () => {
  const tmpDb = path.join(os.tmpdir(), "burp-e2e.sqlite");
  for (const f of [tmpDb, tmpDb + "-wal", tmpDb + "-shm"]) { try { fs.rmSync(f); } catch (e) {} }
  const d1 = makeDb(tmpDb);
  d1._db.exec(fs.readFileSync(path.join(ROOT, "worker", "schema.sql"), "utf8"));
  const ins = d1._db.prepare("INSERT INTO strips (id, strip_date) VALUES (?, ?)");
  ins.run(1, "2026-12-01"); ins.run(2, "2026-12-02"); ins.run(3, "2026-12-03");

  const tmp = path.join(os.tmpdir(), "burp-votes-e2e.mjs");
  fs.copyFileSync(path.join(ROOT, "worker", "src", "index.js"), tmp);
  const W = await import(pathToFileURL(tmp).href);

  // SALT must be >= 32 chars: the duel-token signer refuses shorter secrets.
  const env = { SALT: "e2esalt-e2esalt-e2esalt-e2esalt-0", TOTAL_STRIPS: "3", DB: d1 };
  const ctx = { waitUntil: () => {} };
  if (!globalThis.caches) globalThis.caches = { default: { match: async () => null, put: async () => {} } };

  // IP-per-voter: the Worker dedups one vote per strip per connection (IP),
  // so distinct simulated visitors need distinct cf-connecting-ip values.
  const call = async (method, url, body, ip) => {
    const init = { method, headers: { "cf-connecting-ip": ip || "203.0.113.9" } };
    if (body) { init.headers["content-type"] = "application/json"; init.body = JSON.stringify(body); }
    const res = await W.default.fetch(new Request("https://burp-votes.example" + url, init), env, ctx);
    return { status: res.status, data: await res.json() };
  };

  // three haha (distinct voters: one anon = one vote per strip) + one no on
  // strip 2; one haha on strip 3
  for (const a of ["anon-a-1", "anon-a-2", "anon-a-3"]) await call("POST", "/vote", { strip_id: 2, choice: "haha", anon_id: a }, "198.51.100." + a.slice(-1));
  await call("POST", "/vote", { strip_id: 2, choice: "no", anon_id: "anon-b-1234" }, "198.51.100.40");
  await call("POST", "/vote", { strip_id: 3, choice: "haha", anon_id: "anon-c-1234" }, "198.51.100.41");

  // duplicate vote (same anon AND same connection) must not move the board
  const dup = await call("POST", "/vote", { strip_id: 2, choice: "haha", anon_id: "anon-a-1" }, "198.51.100.1");
  t("duplicate vote answered as duplicate", dup.status === 200 && dup.data.duplicate === true);

  const burp = await call("GET", "/leaderboard?type=burp");
  t("burp board ok", burp.status === 200 && burp.data.ok === true);
  const b0 = burp.data.board[0];
  t("burp board top row carries real counts", b0 && b0.id === 2 && b0.haha === 3 && b0.no === 1 && b0.votes === 4);
  t("burp board ordered by votes", burp.data.board[0].votes >= (burp.data.board[1] ? burp.data.board[1].votes : 0));

  const elo0 = await call("GET", "/leaderboard?type=elo");
  t("elo board empty before duels", elo0.data.board.length === 0);

  // a real signed duel between strips 1 and 2
  const pair = await call("GET", "/duel-pair");
  t("duel-pair returns two strips with counts", pair.data.pair && pair.data.pair.length === 2 &&
    pair.data.pair.every((p) => p.haha !== undefined && p.no !== undefined));
  // The token is signed for the random pair just issued, so the bout must
  // use exactly those two ids (winner/loser order is free; the Worker
  // verifies min/max from the signed payload).
  const ids = pair.data.pair.map((p) => p.id);
  const duel = await call("POST", "/duel", {
    winner_id: ids[0], loser_id: ids[1], duel_token: pair.data.duel_token, anon_id: "anon-a-1234",
  });
  t("duel applies on its signed pair", duel.status === 200 && duel.data.ok === true);

  // replay of the spent token must be refused without double-counting
  const replay = await call("POST", "/duel", {
    winner_id: ids[0], loser_id: ids[1], duel_token: pair.data.duel_token, anon_id: "anon-a-1234",
  });
  t("replayed duel token refused", replay.status === 200 && replay.data.duplicate === true);

  const elo = await call("GET", "/leaderboard?type=elo");
  t("elo board carries ratings + counts", elo.data.board.length >= 1 &&
    elo.data.board.every((r) => r.elo !== undefined && r.haha !== undefined && r.no !== undefined));

  const votes = await call("GET", "/votes/2026-12-02");
  t("/votes by date matches board row", votes.data.strip && votes.data.strip.haha === 3 && votes.data.strip.no === 1);


  // ---------------------------------------------------------- community pruning
  // Fresh strips 10..14 in the same DB; each simulated voter is a distinct
  // anon id AND a distinct IP (the Worker dedups on both).
  for (let i = 10; i <= 14; i++) ins.run(i, "2026-11-" + String(i).padStart(2, "0"));
  env.TOTAL_STRIPS = "14";
  let voterN = 0;
  const vote = (id, choice) => { voterN++; return call("POST", "/vote", { strip_id: id, choice, anon_id: "prune-voter-" + voterN }, "192.0.2." + voterN); };
  const statusOf = (id) => d1._db.prepare("SELECT status FROM strips WHERE id = ?").get(id).status;
  const breakdown = async () => (await call("GET", "/stats")).data.breakdown;

  const b0s = await breakdown();
  t("stats carries a pruned bucket", b0s.pruned === 0);
  t("buckets sum to total", b0s.haha_wins + b0s.no_wins + b0s.unvoted + b0s.tied + b0s.pruned === b0s.total);

  // rule 1: net-negative fast-track at -5
  let last;
  for (let i = 0; i < 4; i++) last = await vote(10, "no");
  t("-4 net stays pending", statusOf(10) === "pending" && last.data.strip.status === "pending");
  last = await vote(10, "no");
  t("-5 net fast-tracks to pruned (vote response says so)", statusOf(10) === "pruned" && last.data.strip.status === "pruned");
  const dedupBefore = d1._db.prepare("SELECT COUNT(*) n FROM vote_dedup").get().n;
  const onPruned = await vote(10, "haha");
  t("vote on a pruned strip refused with 410 PRUNED", onPruned.status === 410 && onPruned.data.code === "PRUNED");
  t("refused vote changed nothing", d1._db.prepare("SELECT burp_haha FROM strips WHERE id = 10").get().burp_haha === 0);
  // the refused vote handed back its dedup slot (no orphan claim)
  t("refused vote released its dedup keys", d1._db.prepare("SELECT COUNT(*) n FROM vote_dedup").get().n === dedupBefore);

  // rule 2: approved at >= 60% once 10 votes are in
  for (let i = 0; i < 6; i++) await vote(11, "haha");
  for (let i = 0; i < 3; i++) await vote(11, "no");
  t("9 votes: still pending", statusOf(11) === "pending");
  last = await vote(11, "no");
  t("6/10 = 60% -> approved", statusOf(11) === "approved" && last.data.strip.status === "approved");

  // rule 3: below 60% at 10+ votes -> pruned
  for (let i = 0; i < 5; i++) await vote(12, "haha");
  for (let i = 0; i < 5; i++) await vote(12, "no");
  t("5/10 = 50% -> pruned", statusOf(12) === "pruned");

  // approved can still be pruned by later votes
  await vote(11, "no");
  t("approved strip dropping to 6/11 (54%) is pruned", statusOf(11) === "pruned");

  // a changed vote also runs the rules: 13 ends at 6 haha / 4 no, then one
  // voter switches haha -> no => 5/10 -> pruned
  const switcher = "prune-switcher-1";
  await call("POST", "/vote", { strip_id: 13, choice: "haha", anon_id: switcher }, "192.0.2.250");
  for (let i = 0; i < 5; i++) await vote(13, "haha");
  for (let i = 0; i < 4; i++) await vote(13, "no");
  t("13 approved before the switch", statusOf(13) === "approved");
  const sw = await call("POST", "/vote", { strip_id: 13, choice: "no", anon_id: switcher }, "192.0.2.250");
  t("switch accepted", sw.status === 200 && sw.data.changed === true);
  t("switched vote re-evaluates -> pruned", statusOf(13) === "pruned" && sw.data.strip.status === "pruned");

  const b1s = await breakdown();
  t("bar counts every pruned strip", b1s.pruned === 4);
  t("buckets still sum to total after pruning", b1s.haha_wins + b1s.no_wins + b1s.unvoted + b1s.tied + b1s.pruned === b1s.total);
  const live = d1._db.prepare("SELECT COUNT(*) n FROM strips WHERE status != 'pruned'").get().n;
  t("non-pruned buckets match live strips", b1s.haha_wins + b1s.no_wins + b1s.unvoted + b1s.tied === live);

  // boards, queue, gallery and month all respect status
  const boardAll = await call("GET", "/leaderboard?type=no");
  t("no pruned strip on any board", boardAll.data.board.every((r) => r.status !== "pruned"));
  const seen = new Set();
  for (let i = 0; i < 25; i++) {
    const q = await call("GET", "/queue");
    if (q.data.strip) seen.add(q.data.strip.status);
  }
  t("queue only serves pending strips", seen.size === 1 && seen.has("pending"));
  const qs = await call("GET", "/queue?skip=2026-12-01,2026-12-02,2026-12-03");
  t("queue honours skip", qs.data.strip && qs.data.strip.date === "2026-11-14");
  d1._db.prepare("UPDATE strips SET status = 'approved' WHERE id = 14").run();
  const qe = await call("GET", "/queue?skip=2026-12-01,2026-12-02,2026-12-03");
  t("queue reports empty when nothing pending is left", qe.data.ok === true && qe.data.empty === true);
  d1._db.prepare("UPDATE strips SET status = 'pending' WHERE id = 14").run();
  const gal = await call("GET", "/strips");
  t("gallery lists approved strips only", gal.status === 200 && gal.data.strips.length >= 0 && gal.data.strips.every((r) => r.status === "approved"));
  const mon = await call("GET", "/month/2026-11");
  t("month feed carries status", mon.data.strips.find((r) => r.date === "2026-11-10").status === "pruned");

  // duel-pair never picks pruned strips; a duel naming one is refused
  for (let i = 0; i < 15; i++) {
    const dp = await call("GET", "/duel-pair");
    if (!dp.data.pair || dp.data.pair.some((p) => p.status === "pruned")) { t("duel-pair excludes pruned", false); break; }
  }
  const tok = await W.signDuelToken(env, 3, 10, Math.floor(Date.now() / 1000) + 300);
  const dpr = await call("POST", "/duel", { winner_id: 3, loser_id: 10, duel_token: tok, anon_id: "duel-pruned-1" }, "192.0.2.240");
  t("duel involving a pruned strip refused", dpr.status === 410 && dpr.data.code === "PRUNED");

  // R2 deletion: a newly pruned strip's image object is deleted
  const deleted = [];
  env.STRIPS = { delete: async (k) => { deleted.push(...[].concat(k)); } };
  const waits = [];
  const ctx2 = { waitUntil: (p) => waits.push(p) };
  d1._db.prepare("UPDATE strips SET image_key = 'r2-secret-key-14' WHERE id = 14").run();
  for (let i = 0; i < 5; i++) {
    voterN++;
    const res = await W.default.fetch(new Request("https://burp-votes.example/vote", {
      method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "192.0.2." + voterN },
      body: JSON.stringify({ strip_id: 14, choice: "no", anon_id: "prune-voter-" + voterN }),
    }), env, ctx2);
    await res.json();
  }
  await Promise.all(waits);
  t("pruning deletes the R2 object", deleted.indexOf("r2-secret-key-14") !== -1);
  t("image_key cleared after delete", d1._db.prepare("SELECT image_key FROM strips WHERE id = 14").get().image_key === null);

  // admin prune: 404 without a token, works with one
  const noTok = await call("POST", "/admin/prune", { ids: [1] });
  t("admin route hidden without token", noTok.status === 404);
  env.ADMIN_TOKEN = "admin-token-for-tests-123";
  const adm = await W.default.fetch(new Request("https://burp-votes.example/admin/prune", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer admin-token-for-tests-123" },
    body: JSON.stringify({ dates: ["2026-12-01"] }),
  }), env, ctx);
  const admBody = await adm.json();
  t("admin prune by date", adm.status === 200 && admBody.pruned === 1 && statusOf(1) === "pruned");
  const b2s = await breakdown();
  t("admin prune moves the bar", b2s.pruned === b1s.pruned + 2 &&
    b2s.haha_wins + b2s.no_wins + b2s.unvoted + b2s.tied + b2s.pruned === b2s.total);
  delete env.STRIPS;


  // ---------------------------------------------------------- R2 image URLs
  // Pages get image addresses ONLY from the Worker, and never for a pruned strip.
  env.IMAGE_BASE = "https://img.example/";
  d1._db.prepare("UPDATE strips SET image_key = 'k-live-2.png' WHERE id = 2").run();
  d1._db.prepare("UPDATE strips SET image_key = 'k-dead-10.png' WHERE id = 10").run(); // pruned, key not yet purged
  const v2 = await call("GET", "/votes/2026-12-02");
  t("/votes gives a live strip its R2 URL", v2.data.strip.image === "https://img.example/k-live-2.png");
  const v10 = await call("GET", "/votes/2026-11-10");
  t("/votes never gives a pruned strip an image", v10.data.strip.status === "pruned" && v10.data.strip.image === null);
  const m11 = await call("GET", "/month/2026-11");
  t("/month never gives a pruned strip an image", m11.data.strips.find((r) => r.date === "2026-11-10").image === null);
  const m12 = await call("GET", "/month/2026-12");
  t("/month carries live R2 URLs", m12.data.strips.find((r) => r.date === "2026-12-02").image === "https://img.example/k-live-2.png");
  const noImg = m12.data.strips.find((r) => r.date === "2026-12-03");
  t("/month: no key -> image null (art still in repo)", noImg.image === null);
  const lbImg = await call("GET", "/leaderboard?type=burp");
  t("boards carry the image field", lbImg.data.board.some((r) => r.image === "https://img.example/k-live-2.png"));
  // purge sweeps pruned keys left behind
  const del2 = [];
  env.STRIPS = { delete: async (k) => { del2.push(...[].concat(k)); } };
  const pr = await W.purgePrunedImages(env, 100);
  t("purge deletes leftover pruned objects only", pr.deleted === 1 && del2.length === 1 && del2[0] === "k-dead-10.png");
  t("live strip keeps its key", d1._db.prepare("SELECT image_key FROM strips WHERE id = 2").get().image_key === "k-live-2.png");
  delete env.STRIPS; delete env.IMAGE_BASE;

  console.log("leaderboard e2e: " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("e2e harness error:", e); process.exit(1); });
