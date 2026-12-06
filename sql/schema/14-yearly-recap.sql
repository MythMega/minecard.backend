-- =============================================================================
-- Yearly recap ("Block Recap") - MineCards
--
-- Apply with:
--   npx wrangler d1 execute minecard-db --file=./sql/schema/14-yearly-recap.sql --remote
--   npx wrangler d1 execute minecard-db --file=./sql/schema/14-yearly-recap.sql --local
--
-- Reference: `src/yearlyRecapService.ts` and the game page `blockyrecap.html`.
--
-- WHY IT EXISTS
--   The community tab of the Block Recap must not aggregate production data on
--   every visit: the workers would scan `trades`, `like_daily_target`,
--   `booster_openings` and `booster_picks` for one page view. One row per year
--   is computed once by `POST /admin/yearlyrecap` (see `tools/yearly_recap.bat`
--   in the game repository), then read by `GET /yearlyrecap?year=…`.
--
-- YEAR 0
--   2026 is the first year a recap can exist (`yearlyRecap.firstYear` in the
--   game configuration). A later year is computed from the rows of that period,
--   never by subtracting a previous recap: the source tables keep their dates.
--
-- `payload` is the JSON the page consumes. It is stored as text so a new field
--   (a new statistic) does not need a schema migration; only a recomputation.
--
-- This script is idempotent (`IF NOT EXISTS`): running it twice loses nothing.
-- =============================================================================

CREATE TABLE IF NOT EXISTS yearlyrecap (
  year INTEGER PRIMARY KEY,
  -- Beginning and end of the covered period, as `YYYY-MM-DD` (inclusive start,
  -- exclusive end). The worker compares them with the `created_at`/`opened_at`
  -- columns of the source tables.
  period_from TEXT NOT NULL,
  period_to TEXT NOT NULL,
  generated_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- JSON document described by `YearlyRecapPayload` in `src/yearlyRecapService.ts`.
  payload TEXT NOT NULL
);
