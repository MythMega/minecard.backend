-- =============================================================================
-- Frame background and animated card effect of the trainer card - MineCards
--
-- Apply with:
--   npx wrangler d1 execute minecard-db      --file=./sql/schema/23-profile-card-frame-effect.sql --remote
--   npx wrangler d1 execute minecard-db-test --file=./sql/schema/23-profile-card-frame-effect.sql --remote
--   npx wrangler d1 execute minecard-db-test --file=./sql/schema/23-profile-card-frame-effect.sql --local
--
-- Reference: `src/cardService.ts`, `src/index.ts` (`DEFAULT_FRAME_BACKGROUND_ID`,
-- `FRAME_BACKGROUND_PATTERN`, `CARD_EFFECT_PATTERN`) and `sql/schema/20-profile-icon-anchors-shapes.sql`.
--
-- WHY IT EXISTS
--   The published trainer card now carries two more presentation fields:
--     - `frame_background_id` : background colour of the pseudo and stats frames
--       (`framebackg_default` when the player bought nothing: the shipped behaviour);
--     - `card_effect_id`      : animated effect id (`''` when there is none).
--   Both are OPTIONAL in `POST /cards` and default to the values below, so an older client keeps
--   publishing its card without changing anything.
--
--   SQLite cannot add a CHECK constraint with ALTER TABLE: the table is rebuilt, like
--   `20-profile-icon-anchors-shapes.sql` does. Every row is copied as is, then the two indexes of
--   the table are recreated: the one of `01-create.sql`, and the partial unique one of
--   `18-deleted-user-cards.sql`.
--
-- NO BEGIN / COMMIT
--   `wrangler d1 execute` refuses `BEGIN TRANSACTION` in a file: the statements go through
--   Durable Object storage, which owns the rollback. The rebuild is therefore ORDERED so that a
--   stopped run never leaves the database without a `cards` table: the copy lands in `cards_next`
--   first, and `cards` is only dropped once the copy is complete. `cards_next` is dropped first if
--   an earlier failed run left it behind, so the file can be replayed safely after an error.
--
--   The copy only reads the columns that existed BEFORE this migration: the two new columns take
--   their default value for every copied row. Do not select `frame_background_id` or
--   `card_effect_id` from the old `cards` table, they do not exist yet.
-- =============================================================================

DROP TABLE IF EXISTS cards_next;

CREATE TABLE cards_next (
  uuid TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  background_card_id TEXT NOT NULL,
  profile_picture_id TEXT NOT NULL,
  title_id TEXT NOT NULL,
  card_color_id TEXT NOT NULL,
  username_color_id TEXT NOT NULL,
  location_id TEXT NOT NULL,
  open_booster INTEGER NOT NULL DEFAULT 0,
  different_cards INTEGER NOT NULL DEFAULT 0,
  date_first_card TEXT NOT NULL,
  level INTEGER NOT NULL DEFAULT 1,
  block_mined INTEGER NOT NULL DEFAULT 0,
  picks INTEGER NOT NULL DEFAULT 0,
  points INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  card_layout TEXT NOT NULL DEFAULT 'classic'
    CHECK (card_layout IN ('classic', 'fullart')),
  profile_icon_size TEXT NOT NULL DEFAULT 'normal'
    CHECK (profile_icon_size IN ('tiny', 'verySmall', 'small', 'normal', 'large', 'veryLarge', 'huge')),
  profile_icon_align TEXT NOT NULL DEFAULT 'center'
    CHECK (profile_icon_align IN (
      'top', 'left', 'center', 'right', 'bottom',
      'topLeft', 'topRight', 'bottomLeft', 'bottomRight'
    )),
  profile_icon_shape TEXT NOT NULL DEFAULT 'normal'
    CHECK (profile_icon_shape IN ('normal', 'round', 'hexagon', 'heart')),
  card_rarity INTEGER NOT NULL DEFAULT 1 CHECK (card_rarity BETWEEN 1 AND 6),
  title_color_id TEXT NOT NULL DEFAULT 'auto',
  -- Background of the pseudo/stats frames: the shipped default keeps the rarity band on top and
  -- the dark panel under it. The worker only syntax-checks the id (`FRAME_BACKGROUND_PATTERN`).
  frame_background_id TEXT NOT NULL DEFAULT 'framebackg_default',
  -- Animated effect of the card, empty when there is none (`CARD_EFFECT_PATTERN`).
  card_effect_id TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (uuid) REFERENCES users(uuid) ON DELETE CASCADE
);

-- Named columns on both sides: the physical order of the previous table is not the one of the
-- table above, and a positional copy would put a value in the wrong column.
INSERT INTO cards_next (
  uuid, username, background_card_id, profile_picture_id, title_id, card_color_id,
  username_color_id, location_id, open_booster, different_cards, date_first_card, level,
  block_mined, picks, points, updated_at, card_layout, profile_icon_size, profile_icon_align,
  profile_icon_shape, card_rarity, title_color_id
)
SELECT
  uuid, username, background_card_id, profile_picture_id, title_id, card_color_id,
  username_color_id, location_id, open_booster, different_cards, date_first_card, level,
  block_mined, picks, points, updated_at, card_layout, profile_icon_size, profile_icon_align,
  profile_icon_shape, card_rarity, title_color_id
FROM cards;

-- Every row is copied: the swap only happens now. The two indexes of the old table go with it.
DROP TABLE cards;

ALTER TABLE cards_next RENAME TO cards;

CREATE INDEX IF NOT EXISTS idx_cards_username ON cards(username);

-- One account per pseudo, case-insensitive, the reserved tombstone name left out
-- (`18-deleted-user-cards.sql`).
CREATE UNIQUE INDEX IF NOT EXISTS idx_cards_username_unique
  ON cards(username COLLATE NOCASE)
  WHERE username <> 'deleted_user';

-- Verify: the frame backgrounds the published cards wear right now.
SELECT frame_background_id, COUNT(*) AS accounts
FROM cards
GROUP BY frame_background_id;
