-- =============================================================================
-- Avatar anchors and silhouettes of the trainer card - MineCards
--
-- Apply with:
--   npx wrangler d1 execute minecard-db      --file=./sql/schema/20-profile-icon-anchors-shapes.sql --remote
--   npx wrangler d1 execute minecard-db-test --file=./sql/schema/20-profile-icon-anchors-shapes.sql --remote
--   npx wrangler d1 execute minecard-db-test --file=./sql/schema/20-profile-icon-anchors-shapes.sql --local
--
-- Reference: `src/index.ts` (`PROFILE_ICON_ALIGNS`, `PROFILE_ICON_SHAPES`),
-- `sql/schema/02-update-card-fields.sql` and `sql/schema/18-deleted-user-cards.sql`.
--
-- WHY IT EXISTS
--   The game offers nine anchors (the four corners added) and four silhouettes (the hexagon and
--   the heart added). The two CHECK constraints written in `02-update-card-fields.sql` still listed
--   the old values, so `POST /cards` refused the WHOLE card of a player who wore one of the new
--   ones, even though the payload validator of the worker accepts it.
--
--   SQLite cannot alter a CHECK constraint: the table is rebuilt, like `11-trade-rarity-6.sql`
--   does for `trades`. Every row is copied as is, then the two indexes of the table are recreated:
--   the one of `01-create.sql`, and the partial unique one of `18-deleted-user-cards.sql` (which
--   replaced the plain unique index of `10-username-unique.sql`).
--
-- NO BEGIN / COMMIT
--   `wrangler d1 execute` refuses `BEGIN TRANSACTION` (and `SAVEPOINT`) in a file: the statements
--   of the file go through Durable Object storage, which owns the rollback. The rebuild is
--   therefore ORDERED so that a stopped run never leaves the database without a `cards` table: the
--   copy lands in `cards_next` first, and `cards` is only dropped once the copy is complete.
--
--   Running the file again after it completed is safe: it rebuilds the same table from the same
--   rows. After a run that stopped halfway, look at `cards_next` before running it again, since the
--   first statement would collide with the table left behind.
-- =============================================================================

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
  -- The nine anchors: the four edges, the centre, and the four corners. The centre is the one a
  -- player who bought nothing wears.
  profile_icon_align TEXT NOT NULL DEFAULT 'center'
    CHECK (profile_icon_align IN (
      'top', 'left', 'center', 'right', 'bottom',
      'topLeft', 'topRight', 'bottomLeft', 'bottomRight'
    )),
  -- The four silhouettes. All of them are free in the game.
  profile_icon_shape TEXT NOT NULL DEFAULT 'normal'
    CHECK (profile_icon_shape IN ('normal', 'round', 'hexagon', 'heart')),
  card_rarity INTEGER NOT NULL DEFAULT 1 CHECK (card_rarity BETWEEN 1 AND 6),
  title_color_id TEXT NOT NULL DEFAULT 'auto',
  FOREIGN KEY (uuid) REFERENCES users(uuid) ON DELETE CASCADE
);

-- Named columns on both sides: the physical order of `02-update-card-fields.sql` is not the one of
-- the table above, and a positional copy would put a colour in a counter.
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

-- Verify: the silhouettes the published cards wear right now.
SELECT profile_icon_shape, COUNT(*) AS accounts
FROM cards
GROUP BY profile_icon_shape;
