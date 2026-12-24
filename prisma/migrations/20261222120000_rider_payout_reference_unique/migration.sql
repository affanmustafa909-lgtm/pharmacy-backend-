-- Blank references are allowed while a payout is pending.
-- Existing duplicate non-empty references must be resolved before deployment.
CREATE UNIQUE INDEX "RiderPayout_nonempty_reference_key"
ON "RiderPayout" ("reference") WHERE "reference" <> '';
