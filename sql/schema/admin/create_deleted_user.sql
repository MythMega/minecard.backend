-- =============================================================================
-- Tombstone account `deleted_user` - MineCards
--
-- Apply once per database, BEFORE anyone can use "Supprimer mes données en ligne":
--   npx wrangler d1 execute minecard-db --file=./sql/schema/admin/create_deleted_user.sql --remote
--   npx wrangler d1 execute minecard-db --file=./sql/schema/admin/create_deleted_user.sql --local
--
-- WHY ONE ACCOUNT
--   A deleted account leaves likes and trades behind. Moving those rows to a real
--   player would rewrite that player's history, so they are moved to this one:
--   UUID `00000000-0000-4000-8000-000000000000`, pseudo `deleted_user`. The
--   pseudo is reserved in `settings/blockednames.json` and refused by `POST /cards`,
--   so no player can take it.
--
-- THE CARD
--   The card exists so the history screens can display a pseudo instead of a bare
--   UUID. It is not followable: the client refuses the tombstone UUID and
--   `GET /lookup` never resolves it, and no trade can target it.
--
-- AUTHENTICATION
--   The code is random and never printed. Even if it leaked, `/account/delete`
--   refuses the tombstone and the card cannot be renamed: the account is data, not
--   a player.
--
-- Idempotent: running it twice keeps the existing rows. If `deleted_user` was
-- already taken by another account, the card insert is ignored and the tombstone
-- keeps its UUID-only existence; the deletion route still works.
-- =============================================================================

INSERT OR IGNORE INTO users (uuid, auth_code)
VALUES ('00000000-0000-4000-8000-000000000000', upper(hex(randomblob(8))));

INSERT OR IGNORE INTO cards (
  uuid,
  username,
  background_card_id,
  profile_picture_id,
  title_id,
  card_color_id,
  username_color_id,
  location_id,
  card_layout,
  profile_icon_size,
  profile_icon_align,
  profile_icon_shape,
  card_rarity,
  title_color_id,
  open_booster,
  different_cards,
  date_first_card,
  level,
  block_mined,
  picks,
  points
)
VALUES (
  '00000000-0000-4000-8000-000000000000',
  'deleted_user',
  'default',
  'default',
  'default',
  'default',
  'default',
  'default',
  'classic',
  'normal',
  'center',
  'normal',
  1,
  'auto',
  0,
  0,
  '2026-01-01',
  1,
  0,
  0,
  0
);

-- The counters merged into this row by `/account/delete`. It starts at zero so the
-- UPSERT always has a conflict target.
INSERT OR IGNORE INTO likes (uuid, like_count, bonus_from_like)
VALUES ('00000000-0000-4000-8000-000000000000', 0, 0);
