-- =============================================================================
-- Friend picks ("Picks d'amis") - MineCards
--
-- Apply with:
--   npx wrangler d1 execute minecard-db --file=./sql/schema/12-friend-picks.sql --remote
--   npx wrangler d1 execute minecard-db --file=./sql/schema/12-friend-picks.sql --local
--
-- Reference: `src/pickService.ts` and `doc/friend-picks.md`.
--
-- The game already keeps the last ten openings of a player in
-- `user_state["boosterHistory"]`, with the shareable code of every pack. The
-- worker cannot read it (a save is an opaque deflate blob), so the client
-- UPLOADS each opening here, and the friend pick simply reads the recent ones
-- of the followed players. Nothing else is derived from it: no collection, no
-- statistics, no Sparks.
--
-- This script is idempotent (`IF NOT EXISTS`): running it twice never loses an
-- opening. It only depends on the `users` table of `01-create.sql` for the
-- authentication code.
-- =============================================================================

-- One opening. `(uuid, code)` is the identity of the pack: the code is built
-- from the extension, the cards and their order, so re-sending the same opening
-- (a retry, a second device) updates the row instead of duplicating it.
--
-- `opened_at` is the timestamp the game's trusted clock gave the opening (the
-- same instant as the collection row); `created_at` is when the worker received
-- it. The 72 h window of a friend pick reads `opened_at`, which is the moment
-- the pack was really opened.
--
-- `cards` is the JSON array of the collection keys of the pack, in draw order:
-- the friend's client does not share its catalogue, so the keys are what let
-- the receiver rebuild the very same five cards locally.
CREATE TABLE IF NOT EXISTS booster_openings (
  uuid TEXT NOT NULL,
  code TEXT NOT NULL,
  set_id TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  godpack INTEGER NOT NULL DEFAULT 0,
  cards TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (uuid, code),
  FOREIGN KEY (uuid) REFERENCES users(uuid) ON DELETE CASCADE
);

-- The only read of the feature: "the last ten openings of this player, newest
-- first". The index keeps it a range scan of one account.
CREATE INDEX IF NOT EXISTS idx_booster_openings_recent
  ON booster_openings(uuid, opened_at DESC);
