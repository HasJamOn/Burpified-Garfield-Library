/**
 * burp-votes — shared voting backend for Burpified-Garfield-Library.
 * Zero dependencies. Cloudflare Worker + D1.
 *
 * Routes
 *   GET  /health
 *   GET  /votes/:id          id = integer 1..TOTAL_STRIPS or "YYYY-MM-DD"
 *   GET  /month/:YYYY-MM     every strip of that month + tallies (edge-cached 60s)
 *   GET  /duel-pair          two random strips + current ratings (2 row reads)
 *   GET  /leaderboard?type=burp|elo|haha|no   top 50, edge-cached 60s
 *   GET  /stats              Vote Breakdown Bar counters (1-row read, no-store)
 *   GET  /queue              one random PENDING strip for the Review Queue
 *                            (?skip=YYYY-MM-DD,... to avoid repeats)
 *   GET  /strips?page=N      APPROVED strips only (gallery), 50/page, edge-cached 60s
 *   POST /admin/prune        {ids|dates:[...]} Bearer ADMIN_TOKEN - manual/takedown prune
 *   POST /admin/purge-images Bearer ADMIN_TOKEN - delete R2 images of pruned strips
 *   POST /vote               {strip_id|date, choice:"haha"|"no", website, anon_id?}
 *                            (a repeat vote with the other choice switches it: {changed:true})
 *   POST /duel               {winner_id|winner_date, loser_id|loser_date, duel_token, website, anon_id?}
 *   POST /voted              {anon_id, ids:[...]}  -> which ids this user already voted on
 *   POST /migrate            {anon_id, items:[...]}  <=200 items per call
 *
 * Quota-safety rules baked in:
 *   - never ORDER BY RANDOM(); random ids picked in JS, WHERE id IN (?,?)
 *   - leaderboard sorts hit idx_strips_burp_votes / idx_strips_elo + edge cache
 *   - one vote per strip per voter, enforced server-side with TWO salted keys
 *     claimed in one batch: SHA-256(SALT + voter + strip) (voter = anon_id or
 *     IP fallback, 1-year TTL) AND SHA-256(SALT + IP + strip) with a 24h TTL,
 *     so clearing localStorage or rotating anon_id cannot re-vote from the
 *     same connection within a day. Raw IPs are never persisted, only hashes.
 *   - probabilistic pruning of expired dedup rows (1% of requests, LIMIT 200)
 *   - /duel-pair matchups are signed: POST /duel must return the HMAC-SHA256
 *     duel_token (10-minute validity, random jti nonce) before any vote is
 *     applied; the jti is claimed in the same D1 batch as the vote dedup keys,
 *     so a replayed token costs zero extra queries and cannot double-count
 *   - community pruning: strips.status (pending|approved|pruned) is set by the
 *     strips_status trigger in schema.sql on every tally change, in the same
 *     transaction as the vote; pruned is final. Votes, switches, imports and
 *     duels never touch a pruned strip, and when an R2 bucket is bound
 *     (STRIPS) a newly pruned strip's image object is deleted outright
 *   - CORS is an origin allowlist (burp-votes-web.pages.dev, localhost dev,
 *     plus https://hasjamon.github.io while the site is still on GitHub
 *     Pages); unlisted origins get no Access-Control-Allow-Origin header
 */

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };
const DEDUP_TTL_SECONDS = 365 * 24 * 60 * 60; // one vote per voter per strip; matches privacy.html
const IP_DEDUP_TTL_SECONDS = 24 * 60 * 60;   // anti-incognito key: same IP + strip, once per 24h
const DUEL_TOKEN_TTL_SECONDS = 10 * 60;      // /duel-pair signature validity
const PRUNE_PROBABILITY = 0.01;
const PRUNE_LIMIT = 200;
const ELO_K = 32;
// Bounded Compare-And-Swap retries for concurrent duels (1 initial attempt
// + 3 retries). Past this we surface CONFLICT_ELO instead of spinning.
const CAS_MAX_ATTEMPTS = 4;
const MIGRATE_MAX_ITEMS = 200;

// ---------------------------------------------------------------- utilities

// Origin allowlist. ALLOWED_ORIGIN env var semantics:
//   unset/empty -> the default list below + localhost dev origins
//   "*"         -> explicit opt-in to open CORS (echoes any origin)
//   a,b,c       -> exact comma-separated allowlist
const DEFAULT_ALLOWED_ORIGINS = new Set([
  "https://burp-votes-web.pages.dev",
  // Current GitHub Pages origin of the site. Drop once the Pages migration
  // is the only serving origin.
  "https://hasjamon.github.io",
]);
const LOCAL_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?$/;

function resolveCorsOrigin(origin, env) {
  if (!origin || typeof origin !== "string") return null;
  const cfg = String((env && env.ALLOWED_ORIGIN) || "").trim();
  if (cfg === "*") return origin;
  if (cfg) {
    return cfg.split(",").map((s) => s.trim()).filter(Boolean).indexOf(origin) !== -1 ? origin : null;
  }
  if (DEFAULT_ALLOWED_ORIGINS.has(origin) || LOCAL_ORIGIN_RE.test(origin)) return origin;
  return null;
}

// Per-request CORS headers. env.__corsOrigin is set once in fetch(); when the
// request origin is not on the allowlist we omit the ACAO header entirely so
// the browser blocks the read, while Vary: Origin keeps shared caches honest.
function corsHeaders(env) {
  const h = {
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    "access-control-expose-headers": "retry-after",
    vary: "origin",
  };
  if (env && env.__corsOrigin) h["access-control-allow-origin"] = env.__corsOrigin;
  return h;
}

function json(body, status, env, extraHeaders) {
  const headers = new Headers(JSON_HEADERS);
  for (const [k, v] of Object.entries(corsHeaders(env))) headers.set(k, v);
  for (const [k, v] of Object.entries(extraHeaders || {})) headers.set(k, v);
  return new Response(JSON.stringify(body), { status: status || 200, headers });
}

function badRequest(message, env) {
  return json({ ok: false, code: "BAD_REQUEST", message }, 400, env);
}

// D1 / platform errors that mean "the free daily budget is gone".
// The regex covers D1's exact quota messages ("D1_USAGE ... exceeded",
// "rows written/read ... limit", "too many rows read") plus the platform
// variants; every D1-touching handler funnels errors through this so they
// map to HTTP 503 + code DAILY_QUOTA_REACHED instead of a generic 500.
const QUOTA_ERROR_RE = /exceeded|quota|rows written|rows read|limit|usage|too many|overload|d1_usage|503/i;
function isQuotaError(err) {
  return QUOTA_ERROR_RE.test(String((err && (err.message || err)) + ""));
}

function invalidDuelTokenResponse(env) {
  return json(
    {
      ok: false,
      code: "INVALID_DUEL_TOKEN",
      message:
        "This matchup's voting token is missing, tampered with or expired. Reload the bout and try again.",
    },
    400,
    env
  );
}

function quotaResponse(env, err, message) {
  if (err) logError(env, "quota", err);
  return json(
    {
      ok: false,
      code: "DAILY_QUOTA_REACHED",
      // Read-only routes pass their own wording: "your vote was saved
      // locally" is false comfort on a GET that wrote nothing.
      message: message ||
        "Global vote limit reached for today! Cloudflare's free daily quota resets at 00:00 UTC. Your vote has been saved locally in your browser.",
    },
    503,
    env
  );
}

function rateLimitedResponse(env) {
  return json(
    {
      ok: false,
      code: "RATE_LIMITED",
      message:
        "Whoa, slow down! Too many votes from your connection\u2014try again in a minute.",
    },
    429,
    env,
    { "retry-after": "60" }
  );
}

// Structured error log (Workers Observability ingests JSON console lines).
// Never echoed to clients: only level/route/message/stack stay server-side.
function logError(env, kind, err) {
  try {
    console.error(JSON.stringify({
      level: "error",
      kind: kind || "internal",
      route: (env && env.__route) || "-",
      message: String((err && err.message) || err),
      stack: (err && err.stack) || null,
    }));
  } catch (e) {
    console.error("[burp-votes] log failure", String(e && e.message));
  }
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function utcDay(tsMs) {
  return new Date(tsMs).toISOString().slice(0, 10); // YYYY-MM-DD
}

// Accepts integer id (1..total) or "YYYY-MM-DD". Returns
// {ok:true, value:<integer>} | {ok:false, message}.
async function resolveStripId(env, raw) {
  const total = parseInt(env.TOTAL_STRIPS, 10) || 17699;
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= total) {
    return { ok: true, value: raw };
  }
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    const n = parseInt(raw, 10);
    if (n >= 1 && n <= total) return { ok: true, value: n };
  }
  if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const row = await env.DB.prepare("SELECT id FROM strips WHERE strip_date = ?").bind(raw).first();
    if (row) return { ok: true, value: row.id };
    return { ok: false, message: "unknown strip date: " + raw };
  }
  return { ok: false, message: "strip_id must be an integer 1.." + total + " or a YYYY-MM-DD date" };
}

function expectedScore(ra, rb) {
  return 1 / (1 + Math.pow(10, (rb - ra) / 400));
}

// Probabilistic prune of expired dedup rows: 1% of requests, <=200 rows.
// DELETE ... LIMIT is not standard SQLite, so bound via rowid subquery.
function maybePruneDedup(env, nowSec) {
  if (Math.random() >= PRUNE_PROBABILITY) return null;
  // Returns the prepared statement (NOT .run()): every caller adds it to a
  // D1 batch, which only accepts statements - a promise there throws.
  return env.DB.prepare("DELETE FROM vote_dedup WHERE rowid IN (SELECT rowid FROM vote_dedup WHERE expires_at < ? LIMIT ?)")
    .bind(nowSec, PRUNE_LIMIT);
}

async function enforceRateLimit(env, request) {
  if (!env.VOTE_LIMITER || typeof env.VOTE_LIMITER.limit !== "function") return null;
  try {
    const { success } = await env.VOTE_LIMITER.limit({ key: request.headers.get("cf-connecting-ip") || "global" });
    if (!success) return rateLimitedResponse(env);
  } catch (e) {
    // binding unavailable (e.g. local dev) - dedup table still guards abuse
  }
  return null;
}

async function readJson(request) {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : null;
  } catch (e) {
    return null;
  }
}

// Voter identity for dedup: the page's anon id when present (so two people
// behind one NAT still each get a vote), raw IP otherwise. Never persisted raw.
function voterIdentity(request, body) {
  const a = body && typeof body.anon_id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(body.anon_id)
    ? body.anon_id : null;
  if (a) return "a:" + a;
  return "i:" + (request.headers.get("cf-connecting-ip") || "unknown");
}

function clientIp(request) {
  return request.headers.get("cf-connecting-ip") || "unknown";
}

async function voterDedupKey(env, identity, stripId) {
  return sha256Hex(String(env.SALT || "") + "|" + identity + "|" + stripId);
}

// Anti-incognito key: same IP may not vote on the same strip more than once
// per 24h, even after clearing localStorage or rotating anon_id. Its row
// expires with (or before) the voter key so pruning cleans both together.
async function ipDedupKey(env, ip, stripId) {
  return sha256Hex(String(env.SALT || "") + "|i:" + ip + "|" + stripId);
}

// Claim the voter key AND the 24h IP key in one D1 batch (plus, for duels,
// the short-lived duel-token jti nonce). Returns
// {state:"ok", keys} | {state:"duplicate", which} | {state:"quota"}.
// On "ok", `keys` lists the dedup rows THIS request inserted, so a later
// write failure can release them (see releaseDedupKeys).
// voterChoice ("haha"/"no", burp votes only) is stored on the voter row so a
// later /vote with the other choice can switch it (see switchBurpVote).
async function claimDedup(env, voterKey, ipKey, nowSec, voterExp, tokenKey, voterChoice) {
  const ipExp = Math.min(nowSec + IP_DEDUP_TTL_SECONDS, voterExp);
  const keys = [voterKey, ipKey];
  const stmts = [
    voterChoice
      ? env.DB.prepare("INSERT OR IGNORE INTO vote_dedup (dedup_key, expires_at, choice) VALUES (?, ?, ?)")
        .bind(voterKey, voterExp, voterChoice)
      : env.DB.prepare("INSERT OR IGNORE INTO vote_dedup (dedup_key, expires_at) VALUES (?, ?)")
        .bind(voterKey, voterExp),
    env.DB.prepare("INSERT OR IGNORE INTO vote_dedup (dedup_key, expires_at) VALUES (?, ?)")
      .bind(ipKey, ipExp),
  ];
  if (tokenKey) {
    stmts.push(
      env.DB.prepare("INSERT OR IGNORE INTO vote_dedup (dedup_key, expires_at) VALUES (?, ?)")
        .bind(tokenKey, nowSec + DUEL_TOKEN_TTL_SECONDS)
    );
    keys.push(tokenKey);
  }
  try {
    const results = await env.DB.batch(stmts);
    const changes = (r) => (r && r.meta && typeof r.meta.changes === "number" ? r.meta.changes : 1);
    if (changes(results[0]) === 0) return { state: "duplicate", which: "voter" };
    if (changes(results[1]) === 0) return { state: "duplicate", which: "ip" };
    if (tokenKey && changes(results[2]) === 0) return { state: "duplicate", which: "token" };
    return { state: "ok", keys };
  } catch (err) {
    if (isQuotaError(err)) return { state: "quota", err };
    throw err;
  }
}

// Best-effort release of dedup keys a request claimed but could not spend
// (e.g. D1's daily row-write quota ran out between the claim batch and the
// counter update). Without this, a quota-failed vote keeps its dedup slot:
// the client's queued retry after the 00:00 UTC reset would be answered
// "duplicate" and silently dropped, losing the visitor's vote forever. The
// claim batch itself is atomic, so a quota error thrown BY claimDedup leaves
// nothing to release; this covers post-claim write failures. Best-effort by
// design: if the release write also fails (quota still exhausted), the keys
// simply expire on their TTL.
async function releaseDedupKeys(env, keys) {
  if (!keys || !keys.length) return;
  try {
    await env.DB.prepare(
      "DELETE FROM vote_dedup WHERE dedup_key IN (" + keys.map(() => "?").join(",") + ")"
    ).bind(...keys).run();
  } catch (err) {
    // intentionally ignored: cleanup must never mask the original error
  }
}

function honeypotTripped(body) {
  // Silently accept bots that fill the hidden field; never touch D1.
  return typeof body.website === "string" && body.website.trim() !== "";
}

// ---- HMAC-signed duel tokens (Web Crypto only, no D1 reads) ----
// /duel-pair signs "ids:<minId>:<maxId>:<expiresAt>:<jti>" with
// HMAC-SHA256(SALT) where jti is a 16-hex-char random nonce, and returns
// "<sig>.<exp>.<jti>". /duel re-verifies signature + expiry (and both strip
// ids, which are inside the signed payload) before touching D1, then claims
// the jti in the SAME batch as the vote dedup keys: a replayed token is a
// no-op, and the short 10-minute TTL bounds the nonce table.

const enc = new TextEncoder();

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(str) {
  const s = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = s.length % 4 ? "====".slice(s.length % 4) : "";
  const bin = atob(s + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function timingSafeEqualBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

async function hmacKey(env) {
  if (String(env.SALT || "").length < 32) {
    throw new Error("SALT secret missing or too short");
  }
  return crypto.subtle.importKey(
    "raw", enc.encode(String(env.SALT || "")),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
  );
}

function randomJti() {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signDuelToken(env, idA, idB, expiresAt) {
  const jti = randomJti();
  const key = await hmacKey(env);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode("ids:" + idA + ":" + idB + ":" + expiresAt + ":" + jti));
  return b64url(new Uint8Array(sig)) + "." + expiresAt + "." + jti;
}

// Returns {ok:true, jti} when signature + expiry check out for exactly this
// (idA, idB) pair (both ids are inside the signed payload), else false.
async function verifyDuelToken(env, token, idA, idB, nowSec) {
  if (typeof token !== "string" || token.length > 200) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  const [sigPart, expPart, jti] = parts;
  if (!sigPart || !jti || !/^[A-Za-z0-9_-]{16}$/.test(jti)) return false;
  const exp = parseInt(expPart, 10);
  if (!Number.isFinite(exp) || String(exp) !== expPart || exp < nowSec) return false;
  const key = await hmacKey(env);
  const ok = await crypto.subtle.verify("HMAC", key, b64urlDecode(sigPart), enc.encode("ids:" + idA + ":" + idB + ":" + expPart + ":" + jti));
  return ok ? { ok: true, jti } : false;
}

// env is optional: with it, a row carrying image_key gets its public R2 URL
// as `image` (null while the art is still served from the repo).
function stripView(row, env) {
  return {
    id: row.id,
    date: row.strip_date,
    haha: row.burp_haha,
    no: row.burp_no,
    votes: row.burp_votes,
    elo: row.elo,
    wins: row.wins,
    losses: row.losses,
    status: row.status,
    image: env ? imageUrl(env, row) : undefined,
  };
}

// ---- community pruning helpers ----

const QUEUE_SKIP_MAX = 20;

// Public image URL for a strip whose art has moved to R2 (image_key set and
// IMAGE_BASE configured). null = the page serves it from the repo path.
function imageUrl(env, row) {
  const base = String((env && env.IMAGE_BASE) || "");
  if (!row || !row.image_key || !base || row.status === "pruned") return null;
  return base.replace(/\/+$/, "") + "/" + row.image_key;
}

function prunedResponse(env, stripId) {
  return json(
    {
      ok: false,
      code: "PRUNED",
      pruned: true,
      strip: { id: stripId, status: "pruned" },
      message: "The community pruned this strip - it is gone for good and takes no more votes.",
    },
    410,
    env
  );
}

// Delete a pruned strip's image from R2 (binding STRIPS), then forget the
// key. Best effort and idempotent: R2 delete of a missing key is a no-op, and
// POST /admin/purge-images sweeps anything a failed delete left behind.
async function deletePrunedImage(env, stripId) {
  if (!env.STRIPS || typeof env.STRIPS.delete !== "function") return false;
  try {
    const row = await env.DB.prepare(
      "SELECT image_key FROM strips WHERE id = ? AND status = 'pruned' AND image_key IS NOT NULL"
    ).bind(stripId).first();
    if (!row) return false;
    await env.STRIPS.delete(row.image_key);
    await env.DB.prepare("UPDATE strips SET image_key = NULL WHERE id = ? AND image_key = ?")
      .bind(stripId, row.image_key).run();
    return true;
  } catch (err) {
    logError(env, "r2-delete", err);
    return false;
  }
}

// Runs the image delete after the response when the runtime allows it.
function afterPrune(env, ctx, row) {
  if (!row || row.status !== "pruned") return;
  const p = deletePrunedImage(env, row.id);
  if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
}

// ---------------------------------------------------------------- handlers

async function handleVote(request, env) {
  const ctx = request.ctx;
  const body = await readJson(request);
  if (!body) return badRequest("body must be a JSON object", env);
  if (honeypotTripped(body)) return json({ ok: true, ignored: true }, 200, env);

  const limited = await enforceRateLimit(env, request);
  if (limited) return limited;

  const choice = body.choice;
  if (choice !== "haha" && choice !== "no") {
    return badRequest('choice must be "haha" or "no"', env);
  }
  const resolved = await resolveStripId(env, body.strip_id !== undefined ? body.strip_id : body.date);
  if (!resolved.ok) return badRequest(resolved.message, env);
  const stripId = resolved.value;

  const nowSec = Math.floor(Date.now() / 1000);
  const identity = voterIdentity(request, body);
  const voterKey = await voterDedupKey(env, identity, stripId);
  const ipKey = await ipDedupKey(env, clientIp(request), stripId);
  const voterExp = nowSec + DEDUP_TTL_SECONDS;
  let claimedKeys = null;

  try {
    // Claim the voter key AND the 24h IP key FIRST, on their own: a duplicate
    // must return before any counter is touched (a batch would apply it too).
    const claim = await claimDedup(env, voterKey, ipKey, nowSec, voterExp, null, choice);
    if (claim.state === "quota") return quotaResponse(env, claim.err);
    if (claim.state === "duplicate" && claim.which === "voter") {
      // Same voter, same strip: this is a change of mind if the choice differs.
      return switchBurpVote(env, stripId, voterKey, choice, ctx);
    }
    if (claim.state === "duplicate") {
      return json(
        { ok: true, duplicate: true, message: "You already voted for this strip from this connection today." },
        200, env
      );
    }
    claimedKeys = claim.keys;

    // "AND status != 'pruned'": a pruned strip takes no votes. The pruning
    // rules themselves run in the strips_status trigger, inside this batch.
    const voteRes = await env.DB.batch([
      env.DB.prepare(
        choice === "haha"
          ? "UPDATE strips SET burp_haha = burp_haha + 1, burp_votes = burp_votes + 1 WHERE id = ? AND status != 'pruned'"
          : "UPDATE strips SET burp_no = burp_no + 1, burp_votes = burp_votes + 1 WHERE id = ? AND status != 'pruned'"
      ).bind(stripId),
      maybePruneDedup(env, nowSec),
    ].filter(Boolean));
    const applied = voteRes[0] && voteRes[0].meta && typeof voteRes[0].meta.changes === "number"
      ? voteRes[0].meta.changes : 1;
    if (applied === 0) {
      // Already pruned: hand the dedup slot back (nothing was counted).
      await releaseDedupKeys(env, claimedKeys);
      return prunedResponse(env, stripId);
    }

    const row = await env.DB.prepare(
      "SELECT id, strip_date, burp_haha, burp_no, burp_votes, status FROM strips WHERE id = ?"
    ).bind(stripId).first();
    afterPrune(env, ctx, row);
    return json({ ok: true, strip: row ? stripView(row, env) : { id: stripId } }, 200, env);
  } catch (err) {
    if (isQuotaError(err)) {
      // Free the dedup slot this request claimed so the client's queued
      // retry after the quota reset is not answered "duplicate".
      await releaseDedupKeys(env, claimedKeys);
      return quotaResponse(env, err);
    }
    throw err;
  }
}

// Move an existing burp vote to the other choice. Both statements are guarded
// by the voter row's stored choice and run in one D1 batch (one transaction),
// so the tally moves exactly once even if two change requests race: the
// loser of the race matches 0 rows in both statements. Votes cast before the
// choice column existed (choice IS NULL) can't be switched - we don't know
// which counter to take the vote back from.
async function switchBurpVote(env, stripId, voterKey, choice, ctx) {
  const from = choice === "haha" ? "no" : "haha";
  // A pruned strip's votes are frozen: no changing your mind afterwards.
  const cur = await env.DB.prepare("SELECT status FROM strips WHERE id = ?").bind(stripId).first();
  if (cur && cur.status === "pruned") return prunedResponse(env, stripId);
  const res = await env.DB.batch([
    env.DB.prepare(
      (choice === "haha"
        ? "UPDATE strips SET burp_haha = burp_haha + 1, burp_no = burp_no - 1"
        : "UPDATE strips SET burp_no = burp_no + 1, burp_haha = burp_haha - 1") +
      " WHERE id = ? AND status != 'pruned' AND EXISTS (SELECT 1 FROM vote_dedup WHERE dedup_key = ? AND choice = ?)"
    ).bind(stripId, voterKey, from),
    env.DB.prepare("UPDATE vote_dedup SET choice = ? WHERE dedup_key = ? AND choice = ?")
      .bind(choice, voterKey, from),
  ]);
  const switched = res[1] && res[1].meta && res[1].meta.changes === 1;
  if (!switched) {
    const prev = await env.DB.prepare("SELECT choice FROM vote_dedup WHERE dedup_key = ?").bind(voterKey).first();
    const same = prev && prev.choice === choice;
    return json(
      {
        ok: true, duplicate: true, choice: prev ? prev.choice || null : null,
        message: same
          ? "You already voted " + (choice === "haha" ? "Haha" : "No") + " for this strip."
          : "This vote was cast before vote changes were possible, so it can't be changed.",
      },
      200, env
    );
  }
  const row = await env.DB.prepare(
    "SELECT id, strip_date, burp_haha, burp_no, burp_votes, status FROM strips WHERE id = ?"
  ).bind(stripId).first();
  afterPrune(env, ctx, row);
  return json({ ok: true, changed: true, choice, strip: row ? stripView(row, env) : { id: stripId } }, 200, env);
}

async function handleDuel(request, env) {
  const body = await readJson(request);
  if (!body) return badRequest("body must be a JSON object", env);
  if (honeypotTripped(body)) return json({ ok: true, ignored: true }, 200, env);

  const limited = await enforceRateLimit(env, request);
  if (limited) return limited;

  const wRaw = body.winner_id !== undefined ? body.winner_id : body.winner_date;
  const lRaw = body.loser_id !== undefined ? body.loser_id : body.loser_date;
  const nowSec = Math.floor(Date.now() / 1000);

  // Fast path: when both sides arrive as integer ids (the normal case — the
  // page votes with the ids it got from /duel-pair), verify the HMAC token
  // with ZERO D1 queries: missing, tampered or expired tokens are rejected
  // with 400 INVALID_DUEL_TOKEN before the database is touched at all.
  const intOk = (v) => typeof v === "number" && Number.isInteger(v) && v >= 1 &&
    v <= (parseInt(env.TOTAL_STRIPS, 10) || 17699);
  if (intOk(wRaw) && intOk(lRaw)) {
    if (wRaw === lRaw) return badRequest("winner and loser must differ", env);
    const lo = Math.min(wRaw, lRaw), hi = Math.max(wRaw, lRaw);
    const tv = await verifyDuelToken(env, body.duel_token, lo, hi, nowSec);
    if (!tv) return invalidDuelTokenResponse(env);
    const wRes0 = { ok: true, value: wRaw };
    const lRes0 = { ok: true, value: lRaw };
    return applyDuel(env, request, body, wRes0, lRes0, nowSec, tv.jti);
  }

  // Date-string path: the ids must be resolved from the strips table first
  // (1-2 row reads), then the same token check gates everything else.
  const wRes = await resolveStripId(env, wRaw);
  if (!wRes.ok) return badRequest("winner: " + wRes.message, env);
  const lRes = await resolveStripId(env, lRaw);
  if (!lRes.ok) return badRequest("loser: " + lRes.message, env);
  if (wRes.value === lRes.value) return badRequest("winner and loser must differ", env);
  const idLo0 = Math.min(wRes.value, lRes.value);
  const idHi0 = Math.max(wRes.value, lRes.value);
  const tv = await verifyDuelToken(env, body.duel_token, idLo0, idHi0, nowSec);
  if (!tv) return invalidDuelTokenResponse(env);
  return applyDuel(env, request, body, wRes, lRes, nowSec, tv.jti);
}

// All checks passed; this is the only function that writes a duel vote.
async function applyDuel(env, request, body, wRes, lRes, nowSec, duelJti) {
  const identity = voterIdentity(request, body);
  const idLo = Math.min(wRes.value, lRes.value);
  const idHi = Math.max(wRes.value, lRes.value);
  const voterKey = await sha256Hex(String(env.SALT || "") + "|" + identity + "|duel|" + idLo + "-" + idHi);
  const ipKey = await sha256Hex(String(env.SALT || "") + "|i:" + clientIp(request) + "|duel|" + idLo + "-" + idHi);
  const voterExp = nowSec + DEDUP_TTL_SECONDS;
  // One-time-use nonce for the signed matchup token (short TTL, same batch).
  const tokenKey = duelJti ? "dt:" + duelJti : null;
  let claimedKeys = null;

  try {
    // Read both strips (one 2-row query via IN, not ORDER BY RANDOM). Wrapped
    // in a helper because a CAS collision below re-reads the freshest ratings.
    const readPair = async () => {
      const { results } = await env.DB.prepare(
        "SELECT id, strip_date, elo, wins, losses, status FROM strips WHERE id IN (?, ?)"
      ).bind(wRes.value, lRes.value).all();
      if (results.length !== 2) return null;
      return {
        winner: results.find((r) => r.id === wRes.value),
        loser: results.find((r) => r.id === lRes.value),
      };
    };
    let pair = await readPair();
    if (!pair) return badRequest("one of the strips does not exist", env);
    if (pair.winner.status === "pruned") return prunedResponse(env, pair.winner.id);
    if (pair.loser.status === "pruned") return prunedResponse(env, pair.loser.id);

    // Claim the voter key, the 24h IP key AND the token jti FIRST, on their
    // own: a duplicate must return before any Elo/win count is touched (a
    // batch would apply them too).
    const claim = await claimDedup(env, voterKey, ipKey, nowSec, voterExp, tokenKey);
    if (claim.state === "quota") return quotaResponse(env, claim.err);
    if (claim.state === "duplicate") {
      return json(
        { ok: true, duplicate: true, message: claim.which === "token" ? "This matchup token was already used." : claim.which === "ip" ? "You already voted in this matchup from this connection today." : "You already voted in this matchup." },
        200, env
      );
    }
    claimedKeys = claim.keys;

    // The Elo writes are compare-and-swap on the ratings we just read:
    // wins/losses are plain atomic +1 increments, but an absolute `elo = ?`
    // would clobber a concurrent duel's rating between our SELECT and this
    // batch. With `AND elo = <read value>` a stale write matches 0 rows. On a
    // collision we re-read the freshest ratings and retry the CAS, bounded by
    // CAS_MAX_ATTEMPTS, so a momentary clash never drops the rating update;
    // only persistent contention surfaces a CONFLICT_ELO (the page reloads a
    // fresh bout). The dedup claim stays spent across retries — a matchup is
    // never double-counted for one voter.
    const d1Changes = (r) => (r && r.meta && typeof r.meta.changes === "number" ? r.meta.changes : 1);
    const pruneStmt = maybePruneDedup(env, nowSec);
    for (let attempt = 1; ; attempt++) {
      const winner = pair.winner, loser = pair.loser;
      const ra = winner.elo, rb = loser.elo;
      const ea = expectedScore(ra, rb);
      const newW = Math.round(ra + ELO_K * (1 - ea));
      const newL = Math.round(rb + ELO_K * (0 - (1 - ea)));
      const duelStmts = [
        env.DB.prepare("UPDATE strips SET elo = ?, wins = wins + 1 WHERE id = ? AND elo = ?").bind(newW, winner.id, ra),
        env.DB.prepare("UPDATE strips SET elo = ?, losses = losses + 1 WHERE id = ? AND elo = ?").bind(newL, loser.id, rb),
      ];
      if (pruneStmt) duelStmts.push(pruneStmt);
      const duelRes = await env.DB.batch(duelStmts);
      if (d1Changes(duelRes[0]) !== 0 && d1Changes(duelRes[1]) !== 0) {
        return json(
          {
            ok: true,
            winner: { id: winner.id, date: winner.strip_date, elo: newW, wins: winner.wins + 1 },
            loser: { id: loser.id, date: loser.strip_date, elo: newL, losses: loser.losses + 1 },
          },
          200,
          env
        );
      }
      // Partial commit: a D1 batch only rolls back on ERROR, and a statement
      // matching 0 rows is NOT an error - so when one side's CAS hit while the
      // other's missed (a concurrent duel touched exactly that strip between
      // our SELECT and this batch), the hit side's wins/elo write is already
      // committed. Revert it here, guarded by the exact values we just wrote,
      // so the retry below cannot count that side twice for the same vote.
      // If the revert itself misses (a third duel landed in between) we fall
      // through to the retry, which recomputes from the freshest ratings.
      if (d1Changes(duelRes[0]) !== 0) {
        try {
          await env.DB.prepare("UPDATE strips SET elo = ?, wins = wins - 1 WHERE id = ? AND elo = ? AND wins = ?")
            .bind(ra, winner.id, newW, winner.wins + 1).run();
        } catch (e) { /* best effort - never mask the original collision */ }
      } else if (d1Changes(duelRes[1]) !== 0) {
        try {
          await env.DB.prepare("UPDATE strips SET elo = ?, losses = losses - 1 WHERE id = ? AND elo = ? AND losses = ?")
            .bind(rb, loser.id, newL, loser.losses + 1).run();
        } catch (e) { /* best effort - never mask the original collision */ }
      }
      if (attempt >= CAS_MAX_ATTEMPTS) {
        return json(
          { ok: false, code: "CONFLICT_ELO", message: "Another duel vote for this strip landed first — load a fresh bout." },
          409,
          env
        );
      }
      // Collision: re-read the latest Elo rows and try the swap again.
      pair = await readPair();
      if (!pair) return badRequest("one of the strips does not exist", env);
    }
  } catch (err) {
    if (isQuotaError(err)) {
      // Free the dedup/token keys this bout claimed so the client's queued
      // retry after the quota reset is not answered "duplicate".
      await releaseDedupKeys(env, claimedKeys);
      return quotaResponse(env, err);
    }
    throw err;
  }
}

// D1 cost is fixed regardless of item count (Workers free plan: 50 D1
// queries per invocation): <=1 date-lookup query, 1 migrated_votes claim
// batch, 1 dedup claim batch, 1 apply batch (+ cleanup only on quota).
async function handleMigrate(request, env) {
  const body = await readJson(request);
  if (!body) return badRequest("body must be a JSON object", env);
  if (honeypotTripped(body)) return json({ ok: true, ignored: true }, 200, env);

  const limited = await enforceRateLimit(env, request);
  if (limited) return limited;

  const anonId = typeof body.anon_id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(body.anon_id) ? body.anon_id : null;
  if (!anonId) return badRequest("anon_id must be 8-64 chars of [A-Za-z0-9_-]", env);
  if (!Array.isArray(body.items)) return badRequest("items must be an array", env);
  if (body.items.length > MIGRATE_MAX_ITEMS) {
    return badRequest("max " + MIGRATE_MAX_ITEMS + " items per request", env);
  }

  const total = parseInt(env.TOTAL_STRIPS, 10) || 17699;
  const nowSec = Math.floor(Date.now() / 1000);
  const voterExp = nowSec + DEDUP_TTL_SECONDS;
  const ipExp = Math.min(nowSec + IP_DEDUP_TTL_SECONDS, voterExp);
  const ip = clientIp(request);
  const isDate = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

  try {
    // Phase 0: resolve every date in ONE query (was one query per item).
    const dates = new Set();
    for (const it of body.items) {
      if (!it || typeof it !== "object") continue;
      for (const v of [it.date, it.strip_id, it.winner, it.winner_date, it.loser, it.loser_date]) {
        if (isDate(v)) dates.add(v);
      }
    }
    const dateToId = {};
    if (dates.size) {
      const list = [...dates];
      const { results } = await env.DB.prepare(
        "SELECT id, strip_date FROM strips WHERE strip_date IN (" + list.map(() => "?").join(",") + ")"
      ).bind(...list).all();
      for (const r of results) dateToId[r.strip_date] = r.id;
    }
    const resolve = (v) => {
      if (isDate(v)) return dateToId[v] || null;
      const n = typeof v === "number" ? v : (typeof v === "string" && /^\d+$/.test(v) ? parseInt(v, 10) : NaN);
      return Number.isInteger(n) && n >= 1 && n <= total ? n : null;
    };

    // Validate items; one vote per strip (burp) or matchup (duel) per call.
    const rejected = [];
    const items = []; // {i, itemKey, burp:{id,choice} | duel:{w,l}}
    const seen = new Set();
    for (let i = 0; i < body.items.length; i++) {
      const it = body.items[i];
      let entry = null;
      if (it && typeof it === "object" && it.kind === "burp" && (it.choice === "haha" || it.choice === "no")) {
        const id = resolve(it.date !== undefined ? it.date : it.strip_id);
        if (id) entry = { i, itemKey: "burp:" + id, burp: { id, choice: it.choice } };
      } else if (it && typeof it === "object" && it.kind === "duel") {
        const w = resolve(it.winner !== undefined ? it.winner : it.winner_date);
        const l = resolve(it.loser !== undefined ? it.loser : it.loser_date);
        if (w && l && w !== l) entry = { i, itemKey: "duel:" + Math.min(w, l) + ":" + Math.max(w, l), duel: { w, l } };
      }
      if (!entry || seen.has(entry.itemKey)) { rejected.push(i); continue; }
      seen.add(entry.itemKey);
      items.push(entry);
    }
    if (!items.length) return json({ ok: true, imported: 0, rejected: rejected.length }, 200, env);

    // Phase 1: claim migrated_votes item keys (re-importing a file = no-op).
    const claimedMig = await env.DB.batch(items.map((e) =>
      env.DB.prepare("INSERT OR IGNORE INTO migrated_votes (anon_id, item_key, strip_id, created_at) VALUES (?, ?, ?, ?)")
        .bind(anonId, e.itemKey, null, nowSec)
    ));
    const fresh = items.filter((e, s) => claimedMig[s] && claimedMig[s].meta && claimedMig[s].meta.changes === 1);
    const migKeys = fresh.map((e) => e.itemKey);
    if (!fresh.length) return json({ ok: true, imported: 0, rejected: rejected.length }, 200, env);

    // Phase 2: claim the SAME voter + 24h IP dedup keys /vote and /duel use,
    // for every fresh item, in ONE batch (2 statements per item).
    const salt = String(env.SALT || "");
    const dedupStmts = [];
    const dedupKeys = [];
    for (const e of fresh) {
      let vk, ik;
      if (e.burp) {
        vk = await voterDedupKey(env, "a:" + anonId, e.burp.id);
        ik = await ipDedupKey(env, ip, e.burp.id);
      } else {
        const lo = Math.min(e.duel.w, e.duel.l), hi = Math.max(e.duel.w, e.duel.l);
        vk = await sha256Hex(salt + "|a:" + anonId + "|duel|" + lo + "-" + hi);
        ik = await sha256Hex(salt + "|i:" + ip + "|duel|" + lo + "-" + hi);
      }
      dedupKeys.push(vk, ik);
      dedupStmts.push(
        e.burp
          ? env.DB.prepare("INSERT OR IGNORE INTO vote_dedup (dedup_key, expires_at, choice) VALUES (?, ?, ?)").bind(vk, voterExp, e.burp.choice)
          : env.DB.prepare("INSERT OR IGNORE INTO vote_dedup (dedup_key, expires_at) VALUES (?, ?)").bind(vk, voterExp),
        env.DB.prepare("INSERT OR IGNORE INTO vote_dedup (dedup_key, expires_at) VALUES (?, ?)").bind(ik, ipExp)
      );
    }
    const releaseAll = async (keysWeInserted) => {
      await releaseDedupKeys(env, keysWeInserted);
      try {
        await env.DB.prepare(
          "DELETE FROM migrated_votes WHERE anon_id = ? AND item_key IN (" + migKeys.map(() => "?").join(",") + ")"
        ).bind(anonId, ...migKeys).run();
      } catch (e) { /* best effort - the client retries either way */ }
    };
    let dedupRes;
    try {
      dedupRes = await env.DB.batch(dedupStmts);
    } catch (err) {
      // D1 batches are atomic: nothing from phase 2 was written.
      if (isQuotaError(err)) { await releaseAll([]); return quotaResponse(env, err); }
      throw err;
    }
    const changed = (r) => (r && r.meta && typeof r.meta.changes === "number" ? r.meta.changes : 1);
    const inserted = []; // dedup keys THIS call created (for quota release)
    const applyStmts = [];
    let applied = 0;
    fresh.forEach((e, k) => {
      const vOk = changed(dedupRes[2 * k]) === 1;
      const iOk = changed(dedupRes[2 * k + 1]) === 1;
      if (vOk) inserted.push(dedupKeys[2 * k]);
      if (iOk) inserted.push(dedupKeys[2 * k + 1]);
      if (!vOk || !iOk) return; // already voted (by this voter or this IP today)
      applied++;
      if (e.burp) {
        applyStmts.push(e.burp.choice === "haha"
          ? env.DB.prepare("UPDATE strips SET burp_haha = burp_haha + 1, burp_votes = burp_votes + 1 WHERE id = ? AND status != 'pruned'").bind(e.burp.id)
          : env.DB.prepare("UPDATE strips SET burp_no = burp_no + 1, burp_votes = burp_votes + 1 WHERE id = ? AND status != 'pruned'").bind(e.burp.id));
      } else {
        applyStmts.push(
          env.DB.prepare("UPDATE strips SET wins = wins + 1, elo = MIN(3000, elo + 8) WHERE id = ? AND status != 'pruned'").bind(e.duel.w),
          env.DB.prepare("UPDATE strips SET losses = losses + 1, elo = MAX(100, elo - 8) WHERE id = ? AND status != 'pruned'").bind(e.duel.l)
        );
      }
    });

    // Phase 3: apply counted votes in ONE batch.
    if (applyStmts.length) {
      try {
        await env.DB.batch(applyStmts);
      } catch (err) {
        if (isQuotaError(err)) { await releaseAll(inserted); return quotaResponse(env, err); }
        throw err;
      }
    }
    return json({ ok: true, imported: applied, rejected: rejected.length }, 200, env);
  } catch (err) {
    if (isQuotaError(err)) return quotaResponse(env, err);
    throw err;
  }
}

// First non-pruned strip at or after a random id, wrapping to the start.
// idx_strips_status_id / the primary key keep this to a handful of row reads
// (no ORDER BY RANDOM()); excludeId keeps the two duel sides distinct.
async function pickLiveStrip(env, startId, excludeId, cols) {
  const base = "SELECT " + cols + " FROM strips WHERE status != 'pruned' AND id != ?";
  return (await env.DB.prepare(base + " AND id >= ? ORDER BY id LIMIT 1").bind(excludeId || 0, startId).first()) ||
    (await env.DB.prepare(base + " ORDER BY id LIMIT 1").bind(excludeId || 0).first());
}

async function handleDuelPair(env) {
  const total = parseInt(env.TOTAL_STRIPS, 10) || 17699;
  const nowSec = Math.floor(Date.now() / 1000);
  const COLS = "id, strip_date, burp_haha, burp_no, burp_votes, elo, wins, losses, status, image_key";
  // Two random starting points; pruned strips never enter a bout.
  const first = await pickLiveStrip(env, Math.floor(Math.random() * total) + 1, 0, COLS);
  const second = first ? await pickLiveStrip(env, Math.floor(Math.random() * total) + 1, first.id, COLS) : null;
  if (!first || !second) {
    return json({ ok: false, code: "NO_STRIPS", message: "Not enough unpruned strips left for a bout." }, 404, env);
  }
  const results = [first, second];
  const lo = Math.min(first.id, second.id);
  const hi = Math.max(first.id, second.id);
  const duelToken = await signDuelToken(env, lo, hi, nowSec + DUEL_TOKEN_TTL_SECONDS);
  return json(
    { ok: true, pair: results.map((r) => stripView(r, env)), duel_token: duelToken, duel_token_expires_in: DUEL_TOKEN_TTL_SECONDS },
    200, env
  );
}

async function handleVotes(env, idRaw) {
  const resolved = await resolveStripId(env, idRaw);
  if (!resolved.ok) return badRequest(resolved.message, env);
  try {
    const row = await env.DB.prepare(
      "SELECT id, strip_date, burp_haha, burp_no, burp_votes, elo, wins, losses, status, image_key FROM strips WHERE id = ?"
    ).bind(resolved.value).first();
    if (!row) return json({ ok: false, code: "NOT_FOUND", message: "no such strip" }, 404, env);
    return json({ ok: true, strip: stripView(row, env) }, 200, env);
  } catch (err) {
    if (isQuotaError(err)) {
      return quotaResponse(env, err, "The shared service hit its daily row limit. Tallies refresh after 00:00 UTC.");
    }
    throw err;
  }
}

async function handleLeaderboard(request, env, url) {
  const type = (url.searchParams.get("type") || "burp").toLowerCase();
  if (type !== "burp" && type !== "elo" && type !== "haha" && type !== "no") {
    return badRequest('type must be "burp", "elo", "haha" or "no"', env);
  }

  const cache = caches.default;
  const cacheKey = new Request(url.toString(), { cf: { cacheTtl: 60 } });
  const cached = await cache.match(cacheKey);
  if (cached) {
    const headers = new Headers(cached.headers);
    for (const [k, v] of Object.entries(corsHeaders(env))) headers.set(k, v);
    headers.set("x-cache", "HIT");
    return new Response(cached.body, { status: cached.status, headers });
  }

  // strip_date ASC breaks score ties deterministically: without it, equally
  // voted strips reorder between queries and the board visibly shuffles on
  // every cache miss. The WHERE clause keeps the matched set to voted strips,
  // so the tie-break sort stays small; the index still serves the scan.
  // burp_haha/burp_no MUST be selected: stripView renames them to haha/no and
  // a missing column serializes as an omitted key, which the page renders as
  // "0 Haha / 0 No" for every row.
  // haha/no boards order by their OWN counter, not by total votes: deriving
  // "most Hahas" from the top-50-by-votes board (the old client behaviour)
  // drops unanimous strips that sit below the vote cutoff (e.g. 25 Haha/0 No
  // missing while 50 mixed-vote strips outrank it on total votes). The WHERE
  // still uses burp_votes (haha > 0 implies votes > 0) so idx_strips_burp_votes
  // narrows the matched set to voted strips; the ORDER BY sort then only runs
  // over that small subset - there is no index on burp_haha/burp_no and none
  // is needed at this scale.
  // Pruned strips are gone: they never appear on a board.
  const SELECT_COLS = "SELECT id, strip_date, burp_haha, burp_no, burp_votes, elo, wins, losses, status, image_key FROM strips";
  const LIVE = " AND status != 'pruned'";
  const sql =
    type === "elo"
      ? SELECT_COLS + " WHERE wins + losses > 0" + LIVE + " ORDER BY elo DESC, wins DESC, strip_date ASC LIMIT 50"
      : type === "haha"
        ? SELECT_COLS + " WHERE burp_votes > 0" + LIVE + " ORDER BY burp_haha DESC, strip_date ASC LIMIT 50"
        : type === "no"
          ? SELECT_COLS + " WHERE burp_votes > 0" + LIVE + " ORDER BY burp_no DESC, strip_date ASC LIMIT 50"
          : SELECT_COLS + " WHERE burp_votes > 0" + LIVE + " ORDER BY burp_votes DESC, strip_date ASC LIMIT 50";
  try {
    const { results } = await env.DB.prepare(sql).all();
    const body = JSON.stringify({ ok: true, type, board: results.map((r) => stripView(r, env)) });
    const headers = new Headers(JSON_HEADERS);
    for (const [k, v] of Object.entries(corsHeaders(env))) headers.set(k, v);
    headers.set("cache-control", "public, max-age=60");
    headers.set("x-cache", "MISS");
    const res = new Response(body, { status: 200, headers });
    // Store a copy without the per-request CORS bits for the shared cache.
    const storeHeaders = new Headers(JSON_HEADERS);
    storeHeaders.set("cache-control", "public, max-age=60");
    if (request.ctx) request.ctx.waitUntil(cache.put(cacheKey, new Response(body, { status: 200, headers: storeHeaders })));
    return res;
  } catch (err) {
    if (isQuotaError(err)) {
      return quotaResponse(env, err, "The shared service hit its daily row limit. Leaderboards and tallies refresh after 00:00 UTC.");
    }
    throw err;
  }
}

// GET /month/:YYYY-MM -> every strip of that month with tallies (edge-cached).
// One query, <=31 rows; month pages use this to show shared counts on load.
async function handleMonth(request, env, ym) {
  if (!/^\d{4}-\d{2}$/.test(ym)) return badRequest("month must be YYYY-MM", env);
  const cache = caches.default;
  const cacheKey = new Request("https://burp-votes.invalid/month/" + ym, { cf: { cacheTtl: 60 } });
  const cached = await cache.match(cacheKey);
  if (cached) {
    const headers = new Headers(cached.headers);
    for (const [k, v] of Object.entries(corsHeaders(env))) headers.set(k, v);
    headers.set("x-cache", "HIT");
    return new Response(cached.body, { status: cached.status, headers });
  }
  try {
    const { results } = await env.DB.prepare(
      "SELECT id, strip_date, burp_haha, burp_no, burp_votes, status, image_key FROM strips WHERE strip_date LIKE ? ORDER BY strip_date"
    ).bind(ym + "-%").all();
    // status lets the month page hide strips the community has pruned.
    const body = JSON.stringify({
      ok: true, month: ym,
      // image: the strip's R2 URL, or null (pruned, or art still in the repo).
      strips: results.map((r) => ({ id: r.id, date: r.strip_date, haha: r.burp_haha, no: r.burp_no, votes: r.burp_votes, status: r.status, image: r.status === "pruned" ? null : imageUrl(env, r) })),
    });
    const headers = new Headers(JSON_HEADERS);
    for (const [k, v] of Object.entries(corsHeaders(env))) headers.set(k, v);
    headers.set("cache-control", "public, max-age=60");
    headers.set("x-cache", "MISS");
    const res = new Response(body, { status: 200, headers });
    const storeHeaders = new Headers(JSON_HEADERS);
    storeHeaders.set("cache-control", "public, max-age=60");
    if (request.ctx) request.ctx.waitUntil(cache.put(cacheKey, new Response(body, { status: 200, headers: storeHeaders })));
    return res;
  } catch (err) {
    if (isQuotaError(err)) {
      return quotaResponse(env, err, "The shared service hit its daily row limit. Leaderboards and tallies refresh after 00:00 UTC.");
    }
    throw err;
  }
}

// POST /voted {anon_id, ids:[...]} -> {voted:[...]} of the ids this voter already
// voted for (permanent per-strip dedup). Read-only; never reveals dedup keys.
async function handleVoted(request, env) {
  const body = await readJson(request);
  if (!body) return badRequest("body must be a JSON object", env);
  if (honeypotTripped(body)) return json({ ok: true, voted: [] }, 200, env);
  const anon = typeof body.anon_id === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(body.anon_id) ? body.anon_id : null;
  if (!anon) return badRequest("anon_id must be 8-64 chars of [A-Za-z0-9_-]", env);
  if (!Array.isArray(body.ids) || body.ids.length === 0 || body.ids.length > 40) {
    return badRequest("ids must be a non-empty array of up to 40 entries", env);
  }
  const wanted = body.ids.filter((x) => (typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x)) || (typeof x === "number" && Number.isInteger(x)));
  if (!wanted.length) return badRequest("ids must be dates or integer ids", env);
  try {
    // resolve ids in one query (dates -> integer ids)
    const dateIds = wanted.filter((x) => typeof x === "string");
    const idMap = {};
    if (dateIds.length) {
      const { results } = await env.DB.prepare(
        "SELECT id, strip_date FROM strips WHERE strip_date IN (" + dateIds.map(() => "?").join(",") + ")"
      ).bind(...dateIds).all();
      for (const r of results) idMap[r.strip_date] = r.id;
    }
    const keys = [];
    const keyToDate = [];
    for (const x of wanted) {
      const sid = typeof x === "string" ? idMap[x] : x;
      if (!sid) continue;
      keys.push(await sha256Hex(String(env.SALT || "") + "|a:" + anon + "|" + sid));
      keyToDate.push(x);
    }
    if (!keys.length) return json({ ok: true, voted: [] }, 200, env);
    const { results } = await env.DB.prepare(
      "SELECT dedup_key, choice FROM vote_dedup WHERE dedup_key IN (" + keys.map(() => "?").join(",") + ")"
    ).bind(...keys).all();
    const hit = new Map(results.map((r) => [r.dedup_key, r.choice || null]));
    const voted = keyToDate.filter((d, i) => hit.has(keys[i]));
    // choices: id -> "haha" | "no" | null (null = cast before choices were stored)
    const choices = {};
    keyToDate.forEach((d, i) => { if (hit.has(keys[i])) choices[d] = hit.get(keys[i]); });
    return json({ ok: true, voted, choices }, 200, env);
  } catch (err) {
    if (isQuotaError(err)) return quotaResponse(env, err);
    throw err;
  }
}

// GET /health — lightweight post-deploy verification (no secrets, no writes).
// Pings D1 with SELECT 1 and reports the connection state. quotaRemaining is
// always null on purpose: D1 does not expose the remaining daily quota through
// SQL, and Workers CPU/memory limits are not queryable from a request either;
// clients still learn about the cap via the 503 DAILY_QUOTA_REACHED path when
// a write actually hits it. Returns 200 when the DB answers, 503 otherwise.
async function handleHealth(env) {
  let db = "disconnected";
  try {
    const row = await env.DB.prepare("SELECT 1 AS ok").first();
    if (row && Number(row.ok) === 1) db = "connected";
    else db = "error";
  } catch (e) {
    db = "error"; // the ping was attempted and failed — not merely "unconfigured"
    logError(env, "health", e);
  }
  const ok = db === "connected";
  return json(
    {
      ok,
      service: "burp-votes",
      db,
      quotaRemaining: null,
      total_strips: parseInt(env.TOTAL_STRIPS, 10) || null,
      time: new Date().toISOString(),
    },
    ok ? 200 : 503,
    env
  );
}

// GET /stats -> the footer Vote Breakdown Bar counters.
// Single-row read from vote_breakdown, a singleton row maintained by SQLite
// triggers (schema.sql) on every strips insert/update/delete. That keeps this
// endpoint at one row read instead of a 17,699-row scan on every page load -
// the D1 free tier charges rows READ, so a live aggregate would burn the
// daily budget in a few hundred visits. No edge cache and cache-control:
// no-store on purpose: clients re-fetch right after votes and must see server
// truth, and one row is cheaper than any cache plumbing.
// Defensive self-heal: if schema.sql was skipped (table or row missing),
// create + backfill from strips in one full scan - rare, one-time, and the
// endpoint stays honest either way.
async function handleStats(env) {
  const SELECT_ROW =
    "SELECT id, haha_wins, no_wins, unvoted, tied, total, updated_at, pruned FROM vote_breakdown WHERE id = 1";
  try {
    let { results } = await env.DB.prepare(SELECT_ROW).all();
    if (!results.length) {
      await env.DB.prepare(
        "CREATE TABLE IF NOT EXISTS vote_breakdown (" +
          "id INTEGER PRIMARY KEY CHECK (id = 1)," +
          "haha_wins INTEGER NOT NULL DEFAULT 0," +
          "no_wins INTEGER NOT NULL DEFAULT 0," +
          "unvoted INTEGER NOT NULL DEFAULT 0," +
          "tied INTEGER NOT NULL DEFAULT 0," +
          "total INTEGER NOT NULL DEFAULT 0," +
          "updated_at INTEGER NOT NULL DEFAULT 0," +
          "pruned INTEGER NOT NULL DEFAULT 0)"
      ).run();
      await env.DB.prepare(
        "INSERT OR IGNORE INTO vote_breakdown (id, haha_wins, no_wins, unvoted, tied, total, updated_at, pruned) " +
          "SELECT 1," +
          " COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_haha > burp_no THEN 1 ELSE 0 END), 0)," +
          " COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_no > burp_haha THEN 1 ELSE 0 END), 0)," +
          " COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_haha = 0 AND burp_no = 0 THEN 1 ELSE 0 END), 0)," +
          " COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_haha = burp_no AND burp_haha > 0 THEN 1 ELSE 0 END), 0)," +
          " COUNT(*), strftime('%s','now')," +
          " COALESCE(SUM(CASE WHEN status = 'pruned' THEN 1 ELSE 0 END), 0) FROM strips"
      ).run();
      ({ results } = await env.DB.prepare(SELECT_ROW).all());
    }
    const b = results[0] || { haha_wins: 0, no_wins: 0, unvoted: 0, tied: 0, total: 0, updated_at: 0, pruned: 0 };
    if (b.pruned === undefined || b.pruned === null) b.pruned = 0;
    return json({ ok: true, breakdown: b }, 200, env, { "cache-control": "no-store" });
  } catch (err) {
    if (isQuotaError(err)) {
      return quotaResponse(env, err, "The shared service hit its daily row limit. Vote stats refresh after 00:00 UTC.");
    }
    throw err;
  }
}


// GET /queue -> ONE random pending strip for the Review Queue. The site
// serves pending strips one at a time here instead of as a browsable list.
// Random start id + "status = 'pending' AND id >= ?" walks idx_strips_status_id
// (a few row reads, never ORDER BY RANDOM()). ?skip=date,date,... (up to 20)
// lets the page avoid showing the visitor the same strip twice in a row.
async function handleQueue(env, url) {
  const total = parseInt(env.TOTAL_STRIPS, 10) || 17699;
  const skip = String(url.searchParams.get("skip") || "")
    .split(",").map((x) => x.trim()).filter((x) => /^\d{4}-\d{2}-\d{2}$/.test(x)).slice(0, QUEUE_SKIP_MAX);
  const notIn = skip.length ? " AND strip_date NOT IN (" + skip.map(() => "?").join(",") + ")" : "";
  const COLS = "id, strip_date, burp_haha, burp_no, burp_votes, elo, wins, losses, status, image_key";
  const start = Math.floor(Math.random() * total) + 1;
  try {
    const row =
      (await env.DB.prepare("SELECT " + COLS + " FROM strips WHERE status = 'pending' AND id >= ?" + notIn + " ORDER BY id LIMIT 1")
        .bind(start, ...skip).first()) ||
      (await env.DB.prepare("SELECT " + COLS + " FROM strips WHERE status = 'pending'" + notIn + " ORDER BY id LIMIT 1")
        .bind(...skip).first());
    if (!row) {
      return json({ ok: true, empty: true, message: "The Review Queue is empty - every strip has been judged." }, 200, env,
        { "cache-control": "no-store" });
    }
    return json({ ok: true, strip: stripView(row, env) }, 200, env,
      { "cache-control": "no-store" });
  } catch (err) {
    if (isQuotaError(err)) {
      return quotaResponse(env, err, "The shared service hit its daily row limit. The Review Queue reopens after 00:00 UTC.");
    }
    throw err;
  }
}

// GET /strips?page=N -> APPROVED strips only (the community-kept gallery),
// best-loved first, 50 per page, edge-cached 60s.
const GALLERY_PAGE_SIZE = 50;
async function handleStrips(request, env, url) {
  const page = Math.max(1, Math.min(1000, parseInt(url.searchParams.get("page") || "1", 10) || 1));
  const cache = caches.default;
  const cacheKey = new Request("https://burp-votes.invalid/strips/" + page, { cf: { cacheTtl: 60 } });
  const cached = await cache.match(cacheKey);
  if (cached) {
    const headers = new Headers(cached.headers);
    for (const [k, v] of Object.entries(corsHeaders(env))) headers.set(k, v);
    headers.set("x-cache", "HIT");
    return new Response(cached.body, { status: cached.status, headers });
  }
  try {
    const { results } = await env.DB.prepare(
      "SELECT id, strip_date, burp_haha, burp_no, burp_votes, elo, wins, losses, status, image_key FROM strips" +
      " WHERE status = 'approved' ORDER BY burp_haha DESC, burp_votes DESC, strip_date ASC LIMIT ? OFFSET ?"
    ).bind(GALLERY_PAGE_SIZE + 1, (page - 1) * GALLERY_PAGE_SIZE).all();
    const more = results.length > GALLERY_PAGE_SIZE;
    const rows = results.slice(0, GALLERY_PAGE_SIZE).map((r) => stripView(r, env));
    const body = JSON.stringify({ ok: true, page, more, strips: rows });
    const headers = new Headers(JSON_HEADERS);
    for (const [k, v] of Object.entries(corsHeaders(env))) headers.set(k, v);
    headers.set("cache-control", "public, max-age=60");
    headers.set("x-cache", "MISS");
    const storeHeaders = new Headers(JSON_HEADERS);
    storeHeaders.set("cache-control", "public, max-age=60");
    if (request.ctx) request.ctx.waitUntil(cache.put(cacheKey, new Response(body, { status: 200, headers: storeHeaders })));
    return new Response(body, { status: 200, headers });
  } catch (err) {
    if (isQuotaError(err)) {
      return quotaResponse(env, err, "The shared service hit its daily row limit. The gallery refreshes after 00:00 UTC.");
    }
    throw err;
  }
}

// ---- admin (Bearer ADMIN_TOKEN secret; routes answer 404 when unset) ----

const ADMIN_PRUNE_MAX = 100;

function adminAuthorized(request, env) {
  const want = String(env.ADMIN_TOKEN || "");
  if (want.length < 16) return false;
  const got = String(request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  return timingSafeEqualBytes(enc.encode(got), enc.encode(want));
}

// POST /admin/prune {ids:[...]} or {dates:[...]} -> prune now (takedown
// requests, bulk removals). Goes through the same status column, so the bar,
// boards, queue and image deletion all follow automatically.
async function handleAdminPrune(request, env) {
  const body = await readJson(request);
  if (!body) return badRequest("body must be a JSON object", env);
  const ids = Array.isArray(body.ids) ? body.ids.filter((x) => Number.isInteger(x) && x > 0) : [];
  const dates = Array.isArray(body.dates) ? body.dates.filter((x) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x)) : [];
  if (!ids.length && !dates.length) return badRequest("give ids:[int] or dates:[YYYY-MM-DD]", env);
  if (ids.length + dates.length > ADMIN_PRUNE_MAX) return badRequest("max " + ADMIN_PRUNE_MAX + " strips per call", env);
  const now = Math.floor(Date.now() / 1000);
  const stmts = [];
  if (ids.length) {
    stmts.push(env.DB.prepare(
      "UPDATE strips SET status = 'pruned', pruned_at = ? WHERE status != 'pruned' AND id IN (" + ids.map(() => "?").join(",") + ")"
    ).bind(now, ...ids));
  }
  if (dates.length) {
    stmts.push(env.DB.prepare(
      "UPDATE strips SET status = 'pruned', pruned_at = ? WHERE status != 'pruned' AND strip_date IN (" + dates.map(() => "?").join(",") + ")"
    ).bind(now, ...dates));
  }
  const res = await env.DB.batch(stmts);
  const pruned = res.reduce((n, r) => n + ((r && r.meta && r.meta.changes) || 0), 0);
  const purge = await purgePrunedImages(env, ADMIN_PRUNE_MAX);
  return json({ ok: true, pruned, images_deleted: purge.deleted }, 200, env);
}

// Delete R2 objects of pruned strips that still hold an image_key.
async function purgePrunedImages(env, limit) {
  if (!env.STRIPS || typeof env.STRIPS.delete !== "function") return { deleted: 0, r2: false };
  const { results } = await env.DB.prepare(
    "SELECT id, image_key FROM strips WHERE status = 'pruned' AND image_key IS NOT NULL LIMIT ?"
  ).bind(limit).all();
  if (!results.length) return { deleted: 0, r2: true };
  await env.STRIPS.delete(results.map((r) => r.image_key));
  await env.DB.batch(results.map((r) =>
    env.DB.prepare("UPDATE strips SET image_key = NULL WHERE id = ? AND image_key = ?").bind(r.id, r.image_key)
  ));
  return { deleted: results.length, r2: true };
}

async function handleAdminPurge(env) {
  const r = await purgePrunedImages(env, 500);
  return json({ ok: true, images_deleted: r.deleted, r2_bound: r.r2 }, 200, env);
}

// ---------------------------------------------------------------- router

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // Per-request CORS origin resolution + route tag for structured logs.
    // A prototype-chained copy keeps the DB/ratelimit bindings reachable
    // while carrying request-scoped values that never leak across requests.
    const reqEnv = Object.create(env);
    reqEnv.__corsOrigin = resolveCorsOrigin(request.headers.get("origin"), env);
    reqEnv.__route = path;
    env = reqEnv;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    request.ctx = ctx;

    try {
      if (path === "/health" && request.method === "GET") {
        return await handleHealth(env);
      }
      if (path === "/duel-pair" && request.method === "GET") {
        return await handleDuelPair(env);
      }
      if (path === "/leaderboard" && request.method === "GET") {
        return await handleLeaderboard(request, env, url);
      }
      if (path === "/stats" && request.method === "GET") {
        return await handleStats(env);
      }
      if (path === "/queue" && request.method === "GET") {
        return await handleQueue(env, url);
      }
      if (path === "/strips" && request.method === "GET") {
        return await handleStrips(request, env, url);
      }
      if (path.startsWith("/admin/")) {
        // Unknown to anyone without the token: same 404 as a missing route.
        if (request.method !== "POST" || !adminAuthorized(request, env)) {
          return json({ ok: false, code: "NOT_FOUND", message: "no such route" }, 404, env);
        }
        if (path === "/admin/prune") return await handleAdminPrune(request, env);
        if (path === "/admin/purge-images") return await handleAdminPurge(env);
        return json({ ok: false, code: "NOT_FOUND", message: "no such route" }, 404, env);
      }
      if (path.startsWith("/votes/") && request.method === "GET") {
        return await handleVotes(env, decodeURIComponent(path.slice("/votes/".length)));
      }
      if (path.startsWith("/month/") && request.method === "GET") {
        return await handleMonth(request, env, decodeURIComponent(path.slice("/month/".length)));
      }
      if (path === "/voted" && request.method === "POST") {
        return await handleVoted(request, env);
      }
      if (path === "/vote" && request.method === "POST") {
        return await handleVote(request, env);
      }
      if (path === "/duel" && request.method === "POST") {
        return await handleDuel(request, env);
      }
      if (path === "/migrate" && request.method === "POST") {
        return await handleMigrate(request, env);
      }
      return json({ ok: false, code: "NOT_FOUND", message: "no such route" }, 404, env);
    } catch (err) {
      if (isQuotaError(err)) return quotaResponse(env, err);
      logError(env, "internal", err);
      // Clean JSON to the client; the stack stays in the Observability log.
      return json({ ok: false, code: "INTERNAL", message: "something burst a gasket; try again shortly" }, 500, env);
    }
  },
};

// Named exports for the unit tests in scripts/test_burp_logic.js (the Workers
// runtime ignores them; the default export is the entrypoint).
export { handleQueue, handleStrips, handleAdminPrune, purgePrunedImages, deletePrunedImage, handleMigrate, handleVote, resolveCorsOrigin, signDuelToken, verifyDuelToken, sha256Hex, isQuotaError, handleHealth, applyDuel, handleLeaderboard, handleDuelPair, handleStats };
