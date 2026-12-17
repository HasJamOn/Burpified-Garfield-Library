-- One-time migration: community pruning (strip status + Pruned bar bucket).
-- Run ONCE against an existing database, BEFORE deploying the Worker that
-- reads strips.status:
--   npx wrangler d1 execute burp-votes --remote --file migrations/0003_strip_status_pruning.sql
-- Fresh databases get all of this from schema.sql and must NOT run it.
-- (SQLite has no ADD COLUMN IF NOT EXISTS; a second run fails harmlessly at
--  the first ALTER with "duplicate column name: status".)
--
-- Cost on D1's free tier: one full pass over strips (~17.7k rows read) for
-- the status backfill and one for the breakdown recount - well inside the
-- daily allowance, but run it once, not repeatedly.

ALTER TABLE strips ADD COLUMN status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','pruned'));
ALTER TABLE strips ADD COLUMN pruned_at INTEGER;
ALTER TABLE strips ADD COLUMN image_key TEXT;
CREATE INDEX IF NOT EXISTS idx_strips_status_id ON strips(status, id);
ALTER TABLE vote_breakdown ADD COLUMN pruned INTEGER NOT NULL DEFAULT 0;

-- Old triggers know nothing about status: drop them before backfilling so
-- the backfill below does not double-move the counters, then recreate.
DROP TRIGGER IF EXISTS burp_breakdown_ins;
DROP TRIGGER IF EXISTS burp_breakdown_del;
DROP TRIGGER IF EXISTS burp_breakdown_upd;
DROP TRIGGER IF EXISTS strips_status;

-- Apply the pruning rules to the votes already cast.
UPDATE strips SET
  status = CASE
    WHEN burp_haha - burp_no <= -5 THEN 'pruned'
    WHEN burp_haha + burp_no >= 10 AND burp_haha * 10 >= (burp_haha + burp_no) * 6 THEN 'approved'
    WHEN burp_haha + burp_no >= 10 THEN 'pruned'
    ELSE 'pending'
  END;
UPDATE strips SET pruned_at = CAST(strftime('%s','now') AS INTEGER) WHERE status = 'pruned';

-- Recount every bucket from scratch (pruned strips leave the vote buckets).
UPDATE vote_breakdown SET
  haha_wins = (SELECT COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_haha > burp_no THEN 1 ELSE 0 END), 0) FROM strips),
  no_wins   = (SELECT COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_no > burp_haha THEN 1 ELSE 0 END), 0) FROM strips),
  unvoted   = (SELECT COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_haha = 0 AND burp_no = 0 THEN 1 ELSE 0 END), 0) FROM strips),
  tied      = (SELECT COALESCE(SUM(CASE WHEN status != 'pruned' AND burp_haha = burp_no AND burp_haha > 0 THEN 1 ELSE 0 END), 0) FROM strips),
  pruned    = (SELECT COUNT(*) FROM strips WHERE status = 'pruned'),
  total     = (SELECT COUNT(*) FROM strips),
  updated_at = strftime('%s','now')
WHERE id = 1;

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
