-- =============================================================================
-- Fast trade ("trade rapide") - MineCards
--
-- Apply with:
--   npx wrangler d1 execute minecard-db --file=./sql/schema/19-trade-wanted.sql --remote
--   npx wrangler d1 execute minecard-db --file=./sql/schema/19-trade-wanted.sql --local
--
-- Reference: `src/tradeService.ts` and `doc/trades.md`.
--
-- `wanted_card_key` is the collection key the initiator asked for (`POST /trades`,
-- `wanted_card_key`). It is NULL for a plain request, so every trade created before this
-- migration keeps working unchanged.
--
-- `fast_accepted_at` records the moment the responder confirmed that exact card instead of
-- choosing one (`POST /trades/respond`, `action: "fast"`). The worker only accepts it when the
-- responder's newest online save holds the card at least twice.
--
-- Run this script ONCE per database: SQLite has no `ADD COLUMN IF NOT EXISTS`, so a second run
-- stops on "duplicate column name" without losing anything (no row is touched).
-- A database created from the current `03-trade-table.sql` already has both columns.
-- =============================================================================

ALTER TABLE trades ADD COLUMN wanted_card_key TEXT;
ALTER TABLE trades ADD COLUMN fast_accepted_at TEXT;
