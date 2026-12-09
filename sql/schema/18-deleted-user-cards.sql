-- =============================================================================
-- Several deleted accounts may share the reserved pseudo - MineCards
--
-- Apply with:
--   npx wrangler d1 execute minecard-db      --file=./sql/schema/18-deleted-user-cards.sql --remote
--   npx wrangler d1 execute minecard-db-test --file=./sql/schema/18-deleted-user-cards.sql --remote
--   npx wrangler d1 execute minecard-db      --file=./sql/schema/18-deleted-user-cards.sql --local
--
-- Reference: `src/accountService.ts` and `sql/schema/10-username-unique.sql`.
--
-- WHY IT EXISTS
--   `POST /account/delete` no longer moves anything to the tombstone account: it wipes the
--   trainer card and renames it `deleted_user`, keeping the UUID. The unique index of
--   `10-username-unique.sql` was written for real players only, and two deleted accounts would
--   collide on that shared pseudonym the second time somebody deletes their data.
--
--   The index becomes PARTIAL: the reserved pseudonym is left out of it, every other pseudo stays
--   unique (case-insensitively, exactly as before). No player can take `deleted_user` - `POST
--   /cards` refuses any pseudo containing it - so the exclusion cannot be abused.
--
-- IDEMPOTENT
--   `DROP INDEX IF EXISTS` / `CREATE UNIQUE INDEX IF NOT EXISTS`: running the script twice is
--   safe, and it reads no other table.
-- =============================================================================

DROP INDEX IF EXISTS idx_cards_username_unique;

CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_username_unique
  ON cards(username COLLATE NOCASE)
  WHERE username <> 'deleted_user';

-- Verify: how many accounts are in the deleted state right now. Each one holds a `cards` row with
-- the reserved pseudo and keeps its likes, its trades and its picks on its own UUID.
SELECT COUNT(*) AS deleted_accounts
FROM cards
WHERE username = 'deleted_user'
  AND uuid <> '00000000-0000-4000-8000-000000000000';
