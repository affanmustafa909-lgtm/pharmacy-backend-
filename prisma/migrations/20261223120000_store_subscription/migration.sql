CREATE TABLE IF NOT EXISTS "StoreSubscription" (
  "id" TEXT PRIMARY KEY,
  "storeId" TEXT NOT NULL,
  "plan" TEXT NOT NULL,
  "price" INTEGER NOT NULL DEFAULT 0,
  "startDate" TIMESTAMP(3) NOT NULL,
  "endDate" TIMESTAMP(3) NOT NULL,
  "paid" BOOLEAN NOT NULL DEFAULT false,
  "maxStaff" INTEGER NOT NULL DEFAULT 2,
  "notes" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS "StoreSubscription_storeId_idx" ON "StoreSubscription"("storeId");
