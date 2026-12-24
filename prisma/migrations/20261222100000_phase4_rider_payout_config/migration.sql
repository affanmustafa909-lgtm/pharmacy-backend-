-- Phase 4 follow-up: admin-configurable rider payout rules stored on the global Setting row.
-- Additive migration only; no production migration has been executed.

ALTER TABLE "Setting" ADD COLUMN "riderPayoutConfig" JSONB NOT NULL DEFAULT '{}';
