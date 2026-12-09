-- =============================================================================
-- Undo `POST /account/delete` for ONE account - MineCards
--
-- ONE-OFF for the OLD deletion mechanic. A deletion does not move anything to the tombstone any
-- more: it empties the trainer card in place and renames it `deleted_user`, so the account keeps
-- its likes, its trades and its picks on its own UUID and comes back by publishing a card. This
-- script only serves a database where an OLDER deletion already parked rows on `deleted_user`.
--
-- Apply with:
--   npx wrangler d1 execute minecard-db --file=./sql/schema/admin/restore_deleted_user_account.sql --remote
--   npx wrangler d1 execute minecard-db --file=./sql/schema/admin/restore_deleted_user_account.sql --local
--
-- Reference: `src/accountService.ts` (`buildDeletionStatements`),
-- `sql/schema/admin/create_deleted_user.sql`.
--
-- WHAT THIS SCRIPT CANNOT DO
--   `/account/delete` DELETES what belongs to the account alone: `cards`,
--   `favorite`, `wishlist`, `saves`, `booster_openings`, `booster_picks`,
--   `yearlyrecap_user`, `userreport` and the `users` row. Nothing here can
--   bring those back - and almost none of it needs to be, because the game
--   holds the same data locally and re-uploads it on its own:
--     - the trainer card comes back by re-publishing it from the game (that is
--       what recreates the `users` and `cards` rows this script needs);
--     - favourites and the wishlist travel with that `POST /cards`;
--     - the online save comes back by uploading the `.save` backup again
--       ("Sauvegarde en ligne") - the blob is not in the database any more,
--       only in the player's own file;
--     - `booster_openings` come back on the next game launch:
--       `FriendPickManager.uploadOpenings()` sends the last ten packs of
--       `user_state["boosterHistory"]` of the restored save (`POST /picks/openings`).
--   What stays lost for good is only what the player never had a copy of: their
--   own `booster_picks` rows (the cards they took from friends' packs, and the
--   notifications of those who took from theirs), a shared yearly recap
--   (`yearlyrecap_user`, replaceable by sharing again) and their old reports
--   (`userreport`).
--
-- WHAT IT MOVES BACK
--   Only three things survived the deletion, parked on the tombstone account
--   `00000000-0000-4000-8000-000000000000` / `deleted_user`:
--     1. `likes`            the received-like counter (`like_count`,
--                           `bonus_from_like`) was MERGED into the tombstone's row;
--     2. `trades`           both sides of the player's trade history were
--                           rewritten to the tombstone UUID;
--     3. `like_daily_target` the likes given and received, day by day, were moved
--                           to the tombstone (a row that collided with the
--                           tombstone's own like of that day was dropped).
--   This script gives them back to PLAYER_UUID below.
--
-- ONE DELETED ACCOUNT ONLY
--   The tombstone has no per-account marker: everything it holds is assumed to
--   belong to the player restored here. That is true while exactly one account
--   has ever used "Supprimer mes données en ligne". Run the two SELECTs of part 0
--   first: if the counts do not look like this player's, another account deleted
--   its data since and its rows are mixed in - restore this one by hand instead.
--
-- IDEMPOTENT, NOT TRANSACTIONAL
--   Every statement moves the rows it names and no others: running the script
--   twice moves nothing the second time (the tombstone is emptied as it goes), so
--   a run interrupted halfway can simply be run again. It is deliberately not
--   wrapped in BEGIN/COMMIT: `wrangler d1 execute` sends each statement in its own
--   request, where a transaction would not span the whole file.
--
-- PREREQUISITES
--   - the player has already re-published their trainer card (a `users` row and a
--     `cards` row must exist for PLAYER_UUID, otherwise the `likes` insert fails
--     on the foreign key);
--   - no open trade of the player exists (`pending` / `proposed`): restoring a
--     history row that went back to `pending` would break
--     `idx_trades_one_open_per_initiator`. The deletion cancels every open trade
--     before moving it, so this only matters for a hand-edited database.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 0. Pre-flight. The player must exist: `users` is the parent of `likes` and of
--    `like_daily_target`, so a wrong or not-yet-recreated UUID makes the first
--    write fail with `FOREIGN KEY constraint failed` and roll back the whole run.
--    This SELECT must answer ONE row - if it answers none, the account does not
--    exist yet and its trainer card has to be published again before running this
--    file. Check the UUID character by character: a single digit is enough.
-- -----------------------------------------------------------------------------
SELECT 'player_account' AS check_name,
       u.uuid,
       u.created_at AS account_created_at,
       c.username,
       c.updated_at AS card_updated_at
FROM users u
LEFT JOIN cards c ON c.uuid = u.uuid
WHERE u.uuid = '2962954b-0dc1-4995-a13f-c71d8d3d8f5b';

-- -----------------------------------------------------------------------------
-- 0b. Look before you leap: what the tombstone is holding right now.
-- -----------------------------------------------------------------------------
-- Received likes parked on the tombstone. Lineaucent's counters should be here.
SELECT uuid, like_count, bonus_from_like, updated_at
FROM likes
WHERE uuid = '00000000-0000-4000-8000-000000000000';

-- Trade history sides parked on the tombstone.
SELECT
  CASE
    WHEN initiator_uuid = '00000000-0000-4000-8000-000000000000' THEN 'initiator'
    ELSE 'responder'
  END AS side,
  status,
  COUNT(*) AS rows
FROM trades
WHERE initiator_uuid = '00000000-0000-4000-8000-000000000000'
   OR responder_uuid = '00000000-0000-4000-8000-000000000000'
GROUP BY side, status;

-- -----------------------------------------------------------------------------
-- 1. Received-like counters: add them back to the player's own row.
--    The tombstone row is reset to zero (its initial state), so a second run of
--    this file moves nothing.
-- -----------------------------------------------------------------------------
INSERT INTO likes (uuid, like_count, bonus_from_like, updated_at)
SELECT '2962954b-0dc1-4995-a13f-c71d8d3d8f5b', like_count, bonus_from_like, datetime('now')
FROM likes
WHERE uuid = '00000000-0000-4000-8000-000000000000'
ON CONFLICT(uuid) DO UPDATE SET
  like_count = likes.like_count + excluded.like_count,
  bonus_from_like = likes.bonus_from_like + excluded.bonus_from_like,
  updated_at = datetime('now');

UPDATE likes
SET like_count = 0,
    bonus_from_like = 0,
    updated_at = datetime('now')
WHERE uuid = '00000000-0000-4000-8000-000000000000';

-- -----------------------------------------------------------------------------
-- 2. Trade history: the two sides are restored independently.
--    A row whose OTHER side is also the tombstone is left alone: restoring it
--    would make the player trade with themself and break
--    `CHECK (initiator_uuid <> responder_uuid)`.
-- -----------------------------------------------------------------------------
UPDATE trades
SET initiator_uuid = '2962954b-0dc1-4995-a13f-c71d8d3d8f5b',
    updated_at = datetime('now')
WHERE initiator_uuid = '00000000-0000-4000-8000-000000000000'
  AND responder_uuid <> '00000000-0000-4000-8000-000000000000';

UPDATE trades
SET responder_uuid = '2962954b-0dc1-4995-a13f-c71d8d3d8f5b',
    updated_at = datetime('now')
WHERE responder_uuid = '00000000-0000-4000-8000-000000000000'
  AND initiator_uuid <> '00000000-0000-4000-8000-000000000000';

-- -----------------------------------------------------------------------------
-- 3. The daily likes: given and received, moved back the same way the deletion
--    moved them out. `OR IGNORE` keeps the row the player already has for that
--    (liker, target, day) - the same collision rule the deletion applies - and
--    the leftovers are then removed, so the tombstone ends up empty.
-- -----------------------------------------------------------------------------
UPDATE OR IGNORE like_daily_target
SET liker_uuid = '2962954b-0dc1-4995-a13f-c71d8d3d8f5b'
WHERE liker_uuid = '00000000-0000-4000-8000-000000000000';

UPDATE OR IGNORE like_daily_target
SET target_uuid = '2962954b-0dc1-4995-a13f-c71d8d3d8f5b'
WHERE target_uuid = '00000000-0000-4000-8000-000000000000';

DELETE FROM like_daily_target
WHERE liker_uuid = '00000000-0000-4000-8000-000000000000'
   OR target_uuid = '00000000-0000-4000-8000-000000000000';

-- -----------------------------------------------------------------------------
-- 4. Verify: the tombstone must hold no like counter, no trade side and no daily
--    like any more, and the player must carry their totals.
-- -----------------------------------------------------------------------------
SELECT 'tombstone_likes' AS check_name, COUNT(*) AS rows_left
FROM likes
WHERE uuid = '00000000-0000-4000-8000-000000000000'
  AND (like_count <> 0 OR bonus_from_like <> 0);

SELECT 'tombstone_trades' AS check_name, COUNT(*) AS rows_left
FROM trades
WHERE initiator_uuid = '00000000-0000-4000-8000-000000000000'
   OR responder_uuid = '00000000-0000-4000-8000-000000000000';

SELECT 'tombstone_daily_likes' AS check_name, COUNT(*) AS rows_left
FROM like_daily_target
WHERE liker_uuid = '00000000-0000-4000-8000-000000000000'
   OR target_uuid = '00000000-0000-4000-8000-000000000000';

SELECT 'player_likes' AS check_name, uuid, like_count, bonus_from_like
FROM likes
WHERE uuid = '2962954b-0dc1-4995-a13f-c71d8d3d8f5b';

SELECT 'player_trades' AS check_name, COUNT(*) AS rows
FROM trades
WHERE initiator_uuid = '2962954b-0dc1-4995-a13f-c71d8d3d8f5b'
   OR responder_uuid = '2962954b-0dc1-4995-a13f-c71d8d3d8f5b';

SELECT 'player_daily_likes' AS check_name, COUNT(*) AS rows
FROM like_daily_target
WHERE liker_uuid = '2962954b-0dc1-4995-a13f-c71d8d3d8f5b'
   OR target_uuid = '2962954b-0dc1-4995-a13f-c71d8d3d8f5b';
