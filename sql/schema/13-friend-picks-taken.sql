-- =============================================================================
-- Cards taken from a friend's pack ("Picks d'amis") - MineCards
--
-- Apply with:
--   npx wrangler d1 execute minecard-db --file=./sql/schema/13-friend-picks-taken.sql --remote
--   npx wrangler d1 execute minecard-db --file=./sql/schema/13-friend-picks-taken.sql --local
--
-- Reference: `src/pickService.ts` and `doc/friend-picks.md`.
--
-- WHY IT EXISTS
--   A friend pick is played on the PICKER's device, but the pack belongs to
--   somebody else: the owner must learn that a card left their pack, and the two
--   players must end up with the SAME friendship XP. The picker therefore
--   reports what they took here, right after the local commit; the owner reads
--   it back (one notification per pick) and credits their side of the
--   friendship with the very `xp` stored in the row.
--
-- ONE PICK PER PACK AND PER PLAYER
--   `(picker_uuid, code)` is the primary key: a pack holds one card for one
--   player, so reporting the same pick twice (a retry, a reload) updates
--   nothing. `code` is the shareable code of the pack, the same string as
--   `booster_openings.code` of its owner.
--
-- A PICK MUST MATCH A REAL OPENING
--   The route refuses a pick whose `code` is not one of the owner's uploads
--   (`booster_openings`): without it, any client could invent picks and gift
--   unlimited friendship XP to anybody.
--
-- `xp` is computed by the worker (`1 + rarity`, 2 to 7) and stored, never
-- recomputed by a client: the owner's side reads the exact amount the picker's
-- side applied, so a later change of the formula cannot desynchronise the two.
--
-- This script is idempotent (`IF NOT EXISTS`): running it twice loses nothing.
-- =============================================================================

CREATE TABLE IF NOT EXISTS booster_picks (
  picker_uuid TEXT NOT NULL,
  code TEXT NOT NULL,
  owner_uuid TEXT NOT NULL,
  card_key TEXT NOT NULL,
  card_name TEXT NOT NULL DEFAULT '',
  card_rarity INTEGER NOT NULL CHECK (card_rarity >= 1 AND card_rarity <= 6),
  xp INTEGER NOT NULL CHECK (xp >= 2 AND xp <= 7),
  picked_at TEXT NOT NULL,
  read_at TEXT,
  PRIMARY KEY (picker_uuid, code),
  FOREIGN KEY (picker_uuid) REFERENCES users(uuid) ON DELETE CASCADE,
  FOREIGN KEY (owner_uuid) REFERENCES users(uuid) ON DELETE CASCADE
);

-- What one owner has not been told yet, newest last: the only read the route
-- makes on this table.
CREATE INDEX IF NOT EXISTS idx_booster_picks_owner ON booster_picks (owner_uuid, read_at);
