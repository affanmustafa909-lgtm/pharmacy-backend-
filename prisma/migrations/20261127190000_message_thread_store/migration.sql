-- MOB-09: pharmacy-scoped MessageThread (additive; preserve existing data)

-- AlterTable
ALTER TABLE "MessageThread" ADD COLUMN IF NOT EXISTS "storeId" TEXT;

-- Consolidate duplicate legacy global threads (storeId IS NULL) per customer:
-- keep the oldest thread, move messages, then remove empty duplicates.
WITH ranked AS (
  SELECT
    id,
    "customerId",
    ROW_NUMBER() OVER (PARTITION BY "customerId" ORDER BY id ASC) AS rn
  FROM "MessageThread"
  WHERE "storeId" IS NULL
),
dupes AS (
  SELECT id, "customerId" FROM ranked WHERE rn > 1
),
keepers AS (
  SELECT id, "customerId" FROM ranked WHERE rn = 1
)
UPDATE "Message" AS m
SET "threadId" = k.id
FROM dupes d
JOIN keepers k ON k."customerId" = d."customerId"
WHERE m."threadId" = d.id;

DELETE FROM "MessageThread" AS t
USING (
  SELECT id
  FROM (
    SELECT
      id,
      ROW_NUMBER() OVER (PARTITION BY "customerId" ORDER BY id ASC) AS rn
    FROM "MessageThread"
    WHERE "storeId" IS NULL
  ) ranked
  WHERE rn > 1
) AS d
WHERE t.id = d.id;

-- ForeignKey (idempotent-ish: drop if exists then add)
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'MessageThread_storeId_fkey'
  ) THEN
    ALTER TABLE "MessageThread"
      ADD CONSTRAINT "MessageThread_storeId_fkey"
      FOREIGN KEY ("storeId") REFERENCES "Store"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Indexes
CREATE INDEX IF NOT EXISTS "MessageThread_storeId_idx" ON "MessageThread"("storeId");

-- Unique for (customerId, storeId). In PostgreSQL, NULL storeId values do not collide with each other.
CREATE UNIQUE INDEX IF NOT EXISTS "MessageThread_customerId_storeId_key"
  ON "MessageThread"("customerId", "storeId");

-- Exactly one legacy global consultation thread per customer (storeId IS NULL).
CREATE UNIQUE INDEX IF NOT EXISTS "MessageThread_customerId_global_key"
  ON "MessageThread"("customerId")
  WHERE "storeId" IS NULL;
