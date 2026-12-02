-- Additive COD collection fields on Order (nullable; existing rows unchanged / remain non-COD).
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "codExpectedAmount" DECIMAL(12,2);
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "codCollectedAmount" DECIMAL(12,2);
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "codCollectedAt" TIMESTAMP(3);
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "codCollectionNote" TEXT NOT NULL DEFAULT '';
