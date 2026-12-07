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

  const env = { SALT: "e2esalt", TOTAL_STRIPS: "3", DB: d1 };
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

  console.log("leaderboard e2e: " + pass + " passed, " + fail + " failed");
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error("e2e harness error:", e); process.exit(1); });
