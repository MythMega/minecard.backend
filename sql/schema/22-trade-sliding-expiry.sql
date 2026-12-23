-- =============================================================================
-- Sliding trade expiry - MineCards
--
-- Apply with:
--   npx wrangler d1 execute minecard-db --file=./sql/schema/22-trade-sliding-expiry.sql --remote
--   npx wrangler d1 execute minecard-db --file=./sql/schema/22-trade-sliding-expiry.sql --local
--
-- Reference: `src/tradeService.ts` and `doc/trades.md`.
--
-- No column changes: `expires_at` already exists. An open trade now expires after 24 h without
-- interaction, capped at five days after its creation. This script gives every still-refundable
-- open trade the deadline of the new rule, computed from its last interaction (`updated_at`),
-- which every action already writes.
--
-- A pending/proposed trade is refundable; an accepted trade is only refundable while neither side
-- claimed its card (once a card was taken it never expires). Closed, completed and half-claimed
-- trades are left untouched. The script is idempotent: running it twice gives the same rows the
-- same deadline.
--
-- The worker also maintains `expires_at` by itself on every interaction, so running this script is
-- only needed to bring EXISTING open trades onto the new rule immediately.
-- =============================================================================

UPDATE trades
SET expires_at = min(
  datetime(updated_at, '+24 hours'),
  datetime(created_at, '+5 days')
)
WHERE status IN ('pending', 'proposed')
   OR (
     status = 'accepted'
     AND initiator_claimed_at IS NULL
     AND responder_claimed_at IS NULL
   );
