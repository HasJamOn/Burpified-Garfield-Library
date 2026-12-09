-- One-time migration for databases created before vote changes existed.
-- Run ONCE, before deploying the Worker that writes vote_dedup.choice:
--   npx wrangler d1 execute burp-votes --remote --file migrations/0002_vote_dedup_choice.sql
-- (SQLite has no ADD COLUMN IF NOT EXISTS; a second run fails harmlessly
--  with "duplicate column name: choice".)
ALTER TABLE vote_dedup ADD COLUMN choice TEXT;
