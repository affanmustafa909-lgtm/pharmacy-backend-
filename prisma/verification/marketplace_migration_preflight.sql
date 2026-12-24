-- Read-only review for the two pending marketplace migrations.
BEGIN TRANSACTION READ ONLY;

SELECT "reference", count(*) AS duplicate_count
FROM "RiderPayout"
WHERE "reference" <> ''
GROUP BY "reference"
HAVING count(*) > 1;

SELECT "riderId", "storeId", "settlementDate", count(*) AS duplicate_count
FROM "CodDailySettlement"
GROUP BY "riderId", "storeId", "settlementDate"
HAVING count(*) > 1;

SELECT tablename, indexname, indexdef
FROM pg_indexes
WHERE schemaname = current_schema()
  AND tablename IN ('RiderPayout', 'CodDailySettlement');

ROLLBACK;
