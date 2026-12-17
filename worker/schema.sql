-- Idempotent schema for the Burpified-Garfield-Library voting backend (D1/SQLite).
-- Safe to re-run: every statement is IF NOT EXISTS.
--
-- strips.id is an INTEGER 1..TOTAL_STRIPS assigned in date order by
-- scripts/seed_d1.py; strip_date is the canonical id used by the site
-- (localStorage keys are "YYYY-MM-DD"). The Worker accepts either form.

CREATE TABLE IF NOT EXISTS strips (
  id          INTEGER PRIMARY KEY,
  strip_date  TEXT    NOT NULL UNIQUE,
  burp_haha   INTEGER NOT NULL DEFAULT 0,   -- "Does it Burp?" Hahaha votes
  burp_no     INTEGER NOT NULL DEFAULT 0,   -- "Does it Burp?" No. votes
  burp_votes  INTEGER NOT NULL DEFAULT 0,   -- burp_haha + burp_no (leaderboard sort)
  elo         INTEGER NOT NULL DEFAULT 1500,-- Burp vs. Burp rating (matches site base)
  wins        INTEGER NOT NULL DEFAULT 0,
  losses      INTEGER NOT NULL DEFAULT 0,
  -- Community pruning (see "The Burp Experiment" page). pending = in the
  -- Review Queue, approved = the crowd kept it, pruned = permanently removed.
  -- Set ONLY by the strips_status trigger below (plus admin prunes); pruned
  -- is final: the trigger never touches a pruned row again.
  status      TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','pruned')),
  pruned_at   INTEGER,                      -- unix seconds, set when status becomes pruned
  image_key   TEXT                          -- unguessable R2 object key; NULL = served from the repo / already deleted
);

-- Leaderboards sort DESC + LIMIT 50: index makes these touch 50 rows.
CREATE INDEX IF NOT EXISTS idx_strips_burp_votes ON strips(burp_votes DESC);
CREATE INDEX IF NOT EXISTS idx_strips_elo       ON strips(elo DESC);
-- Review Queue (random pending strip via id >= ?) and the approved gallery.
CREATE INDEX IF NOT EXISTS idx_strips_status_id ON strips(status, id);

-- Vote Breakdown Bar counters (footer widget). A singleton row maintained by
-- the triggers below on EVERY strips insert/update/delete, so GET /stats is a
-- 1-row read instead of a 17,699-row scan per page load. Every strip sits in
-- exactly ONE bucket, so the five buckets always sum to total:
--   pruned    = status = 'pruned' (whatever its tallies were)
--   and, for every strip that is NOT pruned:
--   haha_wins = more Hahas (burp_haha > burp_no)
--   no_wins   = more Nos   (burp_no > burp_haha)
--   unvoted   = zero votes (haha = 0 AND no = 0)
--   tied      = even votes (haha = no > 0) - excluded from the bar segments,
--               surfaced in the legend
CREATE TABLE IF NOT EXISTS vote_breakdown (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  haha_wins  INTEGER NOT NULL DEFAULT 0,
  no_wins    INTEGER NOT NULL DEFAULT 0,
  unvoted    INTEGER NOT NULL DEFAULT 0,
  tied       INTEGER NOT NULL DEFAULT 0,
  total      INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  pruned     INTEGER NOT NULL DEFAULT 0
);

-- One-time backfill from whatever strips already exist (no-op on re-runs).
INSERT OR IGNORE INTO vote_breakdown (id, haha_wins, no_wins, unvoted, tied, total, updated_at, pruned)
SELECT 1,
  COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_haha > burp_no THEN 1 ELSE 0 END), 0),
  COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_no > burp_haha THEN 1 ELSE 0 END), 0),
  COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_haha = 0 AND burp_no = 0 THEN 1 ELSE 0 END), 0),
  COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_haha = burp_no AND burp_haha > 0 THEN 1 ELSE 0 END), 0),
  COUNT(*),
  strftime('%s','now'),
  COALESCE(SUM(CASE WHEN status = 'pruned' THEN 1 ELSE 0 END), 0)
FROM strips;

-- Breakdown triggers. A strip's bucket is a pure function of
-- (status, burp_haha, burp_no); each trigger moves exactly one strip from its
-- OLD bucket to its NEW bucket, so the counters can never drift from strips.
-- The status trigger's own UPDATE fires burp_breakdown_upd a second time with
-- OLD/NEW describing just the status change; the two moves telescope, so the
-- result is correct whichever of the two triggers SQLite runs first.

-- New strip: counted in total, classified by its own initial state (covers
-- INSERT OR REPLACE too: SQLite fires DELETE then INSERT for a replaced row).
CREATE TRIGGER IF NOT EXISTS burp_breakdown_ins AFTER INSERT ON strips
BEGIN
  UPDATE vote_breakdown SET
    total     = total + 1,
    pruned    = pruned    + (CASE WHEN NEW.status = 'pruned' THEN 1 ELSE 0 END),
    haha_wins = haha_wins + (CASE WHEN NEW.status != 'pruned' AND NEW.burp_haha > NEW.burp_no THEN 1 ELSE 0 END),
    no_wins   = no_wins   + (CASE WHEN NEW.status != 'pruned' AND NEW.burp_no   > NEW.burp_haha THEN 1 ELSE 0 END),
    unvoted   = unvoted   + (CASE WHEN NEW.status != 'pruned' AND NEW.burp_haha = 0 AND NEW.burp_no = 0 THEN 1 ELSE 0 END),
    tied      = tied      + (CASE WHEN NEW.status != 'pruned' AND NEW.burp_haha = NEW.burp_no AND NEW.burp_haha > 0 THEN 1 ELSE 0 END),
    updated_at = strftime('%s','now')
  WHERE id = 1;
END;

-- Removed strip: reverse its classification.
CREATE TRIGGER IF NOT EXISTS burp_breakdown_del AFTER DELETE ON strips
BEGIN
  UPDATE vote_breakdown SET
    total     = total - 1,
    pruned    = pruned    - (CASE WHEN OLD.status = 'pruned' THEN 1 ELSE 0 END),
    haha_wins = haha_wins - (CASE WHEN OLD.status != 'pruned' AND OLD.burp_haha > OLD.burp_no THEN 1 ELSE 0 END),
    no_wins   = no_wins   - (CASE WHEN OLD.status != 'pruned' AND OLD.burp_no   > OLD.burp_haha THEN 1 ELSE 0 END),
    unvoted   = unvoted   - (CASE WHEN OLD.status != 'pruned' AND OLD.burp_haha = 0 AND OLD.burp_no = 0 THEN 1 ELSE 0 END),
    tied      = tied      - (CASE WHEN OLD.status != 'pruned' AND OLD.burp_haha = OLD.burp_no AND OLD.burp_haha > 0 THEN 1 ELSE 0 END),
    updated_at = strftime('%s','now')
  WHERE id = 1;
END;

-- Tallies or status changed: move the strip between buckets (old -> new).
-- Runs inside the same transaction as the strips UPDATE, so concurrent votes
-- serialize and the counters can never drift from the strips table.
CREATE TRIGGER IF NOT EXISTS burp_breakdown_upd AFTER UPDATE OF burp_haha, burp_no, status ON strips
WHEN OLD.burp_haha IS NOT NEW.burp_haha OR OLD.burp_no IS NOT NEW.burp_no OR OLD.status IS NOT NEW.status
BEGIN
  UPDATE vote_breakdown SET
    pruned    = pruned
                - (CASE WHEN OLD.status = 'pruned' THEN 1 ELSE 0 END)
                + (CASE WHEN NEW.status = 'pruned' THEN 1 ELSE 0 END),
    haha_wins = haha_wins
                - (CASE WHEN OLD.status != 'pruned' AND OLD.burp_haha > OLD.burp_no THEN 1 ELSE 0 END)
                + (CASE WHEN NEW.status != 'pruned' AND NEW.burp_haha > NEW.burp_no THEN 1 ELSE 0 END),
    no_wins   = no_wins
                - (CASE WHEN OLD.status != 'pruned' AND OLD.burp_no   > OLD.burp_haha THEN 1 ELSE 0 END)
                + (CASE WHEN NEW.status != 'pruned' AND NEW.burp_no   > NEW.burp_haha THEN 1 ELSE 0 END),
    unvoted   = unvoted
                - (CASE WHEN OLD.status != 'pruned' AND OLD.burp_haha = 0 AND OLD.burp_no = 0 THEN 1 ELSE 0 END)
                + (CASE WHEN NEW.status != 'pruned' AND NEW.burp_haha = 0 AND NEW.burp_no = 0 THEN 1 ELSE 0 END),
    tied      = tied
                - (CASE WHEN OLD.status != 'pruned' AND OLD.burp_haha = OLD.burp_no AND OLD.burp_haha > 0 THEN 1 ELSE 0 END)
                + (CASE WHEN NEW.status != 'pruned' AND NEW.burp_haha = NEW.burp_no AND NEW.burp_haha > 0 THEN 1 ELSE 0 END),
    updated_at = strftime('%s','now')
  WHERE id = 1;
END;

-- The pruning rules, evaluated on every tally change (new vote, switched
-- vote, imported vote) in the same transaction as the vote itself:
--   1. net-negative fast-track: haha - no <= -5            -> pruned
--   2. at 10+ votes: haha / total >= 60%                   -> approved
--   3. at 10+ votes: below 60%                             -> pruned
--   otherwise the status is unchanged.
-- Integer math only (haha*10 >= total*6). An approved strip can still be
-- pruned by later votes; a pruned strip is final (WHEN clause).
CREATE TRIGGER IF NOT EXISTS strips_status AFTER UPDATE OF burp_haha, burp_no ON strips
WHEN NEW.status != 'pruned'
BEGIN
  UPDATE strips SET
    status = CASE
      WHEN NEW.burp_haha - NEW.burp_no <= -5 THEN 'pruned'
      WHEN NEW.burp_haha + NEW.burp_no >= 10 AND NEW.burp_haha * 10 >= (NEW.burp_haha + NEW.burp_no) * 6 THEN 'approved'
      WHEN NEW.burp_haha + NEW.burp_no >= 10 THEN 'pruned'
      ELSE NEW.status
    END,
    pruned_at = CASE
      WHEN NEW.burp_haha - NEW.burp_no <= -5
        OR (NEW.burp_haha + NEW.burp_no >= 10 AND NEW.burp_haha * 10 < (NEW.burp_haha + NEW.burp_no) * 6)
      THEN CAST(strftime('%s','now') AS INTEGER)
      ELSE pruned_at
    END
  WHERE id = NEW.id;
END;

-- Anti-spam dedup. dedup_key = SHA-256(SALT || IP || strip_id || YYYY-MM-DD)
-- computed in the Worker; the raw IP is never stored. One vote per IP per
-- strip per day. expires_at = unix seconds, TTL 24h; pruned probabilistically.
-- choice: "haha"/"no" on a burp vote's voter row so the voter can switch it
-- later (POST /vote with the other choice). NULL for IP/duel/token rows and
-- for votes cast before the column existed. Existing databases: run
-- worker/migrations/0002_vote_dedup_choice.sql once.
CREATE TABLE IF NOT EXISTS vote_dedup (
  dedup_key  TEXT    PRIMARY KEY,
  expires_at INTEGER NOT NULL,
  choice     TEXT
);
CREATE INDEX IF NOT EXISTS idx_vote_dedup_expires ON vote_dedup(expires_at);

-- Imported localStorage votes (POST /migrate). Dedup key is anon_id + a
-- per-item key derived from the vote itself, so re-importing the same file
-- is a no-op. Raw anon_id only - no IP, no other identifiers.
CREATE TABLE IF NOT EXISTS migrated_votes (
  anon_id    TEXT    NOT NULL,
  item_key   TEXT    NOT NULL,
  strip_id   INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (anon_id, item_key)
);
