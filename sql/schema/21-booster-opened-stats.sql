-- =============================================================================
-- Booster opened stats - MineCards
--
-- Apply with:
--   npx wrangler d1 execute minecard-db --file=./sql/schema/21-booster-opened-stats.sql --remote
--   npx wrangler d1 execute minecard-db --file=./sql/schema/21-booster-opened-stats.sql --local
--
-- Reference: `src/pickService.ts` and `src/yearlyRecapService.ts`.
--
-- One row per year and extension, giving the number of boosters opened in that
-- year and how many of them were godpacks. The yearly recap reads these rows
-- instead of `booster_openings`, which only keeps the ten newest openings of
-- each account.
--
-- `insertOpenings()` increments the row of the year of `opened_at` when an
-- opening is uploaded for the first time; a repeated upload is not counted
-- again, and trimming `booster_openings` never decrements it.
--
-- The backfill below counts the openings already stored. It is idempotent
-- (`INSERT OR IGNORE`): running this file twice never adds them twice.
-- =============================================================================

CREATE TABLE IF NOT EXISTS booster_opened_stats (
  year INTEGER NOT NULL,
  set_id TEXT NOT NULL,
  opened INTEGER NOT NULL DEFAULT 0,
  godpacks INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (year, set_id)
);

INSERT OR IGNORE INTO booster_opened_stats (year, set_id, opened, godpacks, updated_at)
SELECT CAST(substr(opened_at, 1, 4) AS INTEGER) AS year,
       set_id,
       COUNT(*) AS opened,
       SUM(CASE WHEN godpack = 1 THEN 1 ELSE 0 END) AS godpacks,
       datetime('now')
  FROM booster_openings
 WHERE opened_at GLOB '[0-9][0-9][0-9][0-9]-*'
 GROUP BY year, set_id;
