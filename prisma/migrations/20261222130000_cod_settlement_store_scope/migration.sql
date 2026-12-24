-- Preserve all historical settlements. Duplicate scopes require manual review.
BEGIN;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "CodDailySettlement"
    GROUP BY "riderId", "storeId", "settlementDate"
    HAVING COUNT(*) > 1
  ) THEN
    RAISE EXCEPTION 'Duplicate COD settlement rider/store/date scopes require review';
  END IF;
END $$;
CREATE UNIQUE INDEX "CodDailySettlement_riderId_storeId_settlementDate_key"
  ON "CodDailySettlement" ("riderId", "storeId", "settlementDate");
DROP INDEX IF EXISTS "CodDailySettlement_riderId_settlementDate_key";
COMMIT;
