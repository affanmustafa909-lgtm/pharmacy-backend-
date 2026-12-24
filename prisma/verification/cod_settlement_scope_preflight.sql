-- Read-only checks for an operator to review before deploying the scope migration.
-- These queries do not establish whether a historical snapshot includes another
-- store's cash. Compare source records and reconciliation history manually.
BEGIN TRANSACTION READ ONLY;

-- Any result prevents creation of the new unique index.
SELECT "riderId", "storeId", "settlementDate", count(*) AS duplicate_count
FROM "CodDailySettlement"
GROUP BY "riderId", "storeId", "settlementDate"
HAVING count(*) > 1;

-- Check the deployed indexes for schema drift.
SELECT indexname, indexdef
FROM pg_indexes
WHERE schemaname = current_schema() AND tablename = 'CodDailySettlement';

-- Identify historical rider/day records with collections at other pharmacies.
-- Prisma stores timestamps in UTC; business dates use Asia/Karachi.
SELECT s.id AS settlement_id, s."riderId", s."storeId", s."settlementDate",
       count(DISTINCT o."storeId") AS other_store_count
FROM "CodDailySettlement" s
JOIN "Order" o ON o."riderId" = s."riderId"
  AND o."storeId" <> s."storeId"
  AND o."codCollectedAt" IS NOT NULL
  AND ((o."codCollectedAt" AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Karachi')::date::text = s."settlementDate"
GROUP BY s.id, s."riderId", s."storeId", s."settlementDate";

ROLLBACK;
