-- =============================================================================
-- Shared personal yearly recaps ("Block Recap") - MineCards
--
-- Apply with:
--   npx wrangler d1 execute minecard-db --file=./sql/schema/15-yearly-recap-user.sql --remote
--   npx wrangler d1 execute minecard-db-test --file=./sql/schema/15-yearly-recap-user.sql --remote
--
-- Reference: `src/yearlyRecapService.ts` and the game page `blockyrecap.html`.
--
-- WHY IT EXISTS
--   The Share button of the personal recap publishes what the page displays
--   (profile, title, avatar, counters and friends) so a visitor can open the
--   generated link without an account. One row per (year, uuid) keeps the
--   current share of a year replaceable: publishing again overwrites the same
--   row instead of accumulating snapshots.
--
-- `payload` is a JSON document, like `yearlyrecap.payload`: a new displayed
--   statistic does not need a schema migration. The worker validates the
--   authentication pair before writing and caps the document size.
--
-- The foreign key keeps a deleted account from leaving a public share behind;
-- `accountService` also deletes the row explicitly so the rule survives a
-- database created without foreign-key enforcement.
-- =============================================================================

CREATE TABLE IF NOT EXISTS yearlyrecap_user (
  year INTEGER NOT NULL,
  uuid TEXT NOT NULL,
  generated_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- JSON document described by `SharedRecapStats` in `src/yearlyRecapService.ts`.
  payload TEXT NOT NULL,
  PRIMARY KEY (year, uuid),
  FOREIGN KEY (uuid) REFERENCES users(uuid) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_yearlyrecap_user_uuid ON yearlyrecap_user(uuid);
