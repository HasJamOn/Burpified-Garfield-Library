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
  losses      INTEGER NOT NULL DEFAULT 0
);

-- Leaderboards sort DESC + LIMIT 50: index makes these touch 50 rows.
CREATE INDEX IF NOT EXISTS idx_strips_burp_votes ON strips(burp_votes DESC);
CREATE INDEX IF NOT EXISTS idx_strips_elo       ON strips(elo DESC);

-- Anti-spam dedup. dedup_key = SHA-256(SALT || IP || strip_id || YYYY-MM-DD)
-- computed in the Worker; the raw IP is never stored. One vote per IP per
-- strip per day. expires_at = unix seconds, TTL 24h; pruned probabilistically.
CREATE TABLE IF NOT EXISTS vote_dedup (
  dedup_key  TEXT    PRIMARY KEY,
  expires_at INTEGER NOT NULL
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
