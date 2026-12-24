-- Reconcile external/db-push schema changes that are absent from migration history.
-- Additive migration only. No destructive operations.

ALTER TABLE "Order"
  ADD COLUMN IF NOT EXISTS "pickupPackageCode" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "pickupPackageCondition" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "pickupQuantityVerified" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "pickupRejectedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "pickupRejectionReason" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "pickupRejectedByRiderId" TEXT,
  ADD COLUMN IF NOT EXISTS "deliveryReturnInitiatedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deliveryReturnInitiatedByRiderId" TEXT,
  ADD COLUMN IF NOT EXISTS "deliveryReturnNote" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "deliveryReturnedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deliveryReturnConfirmedById" TEXT,
  ADD COLUMN IF NOT EXISTS "deliveryReturnCondition" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "deliveryReturnEvidenceKey" TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS "deliveryRetryCount" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "lastDeliveryRetryAt" TIMESTAMP(3);

DO $$ BEGIN
  ALTER TYPE "OrderStatus" ADD VALUE 'returned_to_pharmacy';
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TYPE "StockMovementReason" ADD VALUE 'delivery_return';
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

ALTER TABLE "User"
  ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "emailVerificationToken" TEXT,
  ADD COLUMN IF NOT EXISTS "emailVerificationExpires" TIMESTAMP(3);

DO $$ BEGIN
  CREATE TYPE "CodSettlementStatus" AS ENUM ('open', 'submitted', 'approved', 'rejected');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "CodDiscrepancyCategory" AS ENUM ('short_cash', 'excess_cash', 'missing_collection', 'incorrect_amount', 'duplicate_tx');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "CodDiscrepancyStatus" AS ENUM ('open', 'reviewed', 'resolved', 'rejected');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "CodDailySettlement" (
  "id" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "riderId" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "settlementDate" TEXT NOT NULL,
  "shiftId" TEXT,
  "expectedCod" DECIMAL(12,2) NOT NULL,
  "collectedCod" DECIMAL(12,2) NOT NULL,
  "submittedCash" DECIMAL(12,2) NOT NULL,
  "reconciledCash" DECIMAL(12,2) NOT NULL,
  "remainingCash" DECIMAL(12,2) NOT NULL,
  "discrepancyTotal" DECIMAL(12,2) NOT NULL,
  "orderCount" INTEGER NOT NULL DEFAULT 0,
  "status" "CodSettlementStatus" NOT NULL DEFAULT 'submitted',
  "note" TEXT NOT NULL DEFAULT '',
  "reviewNote" TEXT NOT NULL DEFAULT '',
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CodDailySettlement_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CodDailySettlement_reference_key"
  ON "CodDailySettlement"("reference");
CREATE UNIQUE INDEX IF NOT EXISTS "CodDailySettlement_riderId_settlementDate_key"
  ON "CodDailySettlement"("riderId", "settlementDate");
CREATE INDEX IF NOT EXISTS "CodDailySettlement_status_createdAt_idx"
  ON "CodDailySettlement"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "CodDailySettlement_storeId_settlementDate_idx"
  ON "CodDailySettlement"("storeId", "settlementDate");

DO $$ BEGIN
  ALTER TABLE "CodDailySettlement"
    ADD CONSTRAINT "CodDailySettlement_reviewedById_fkey"
    FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "CodDailySettlement"
    ADD CONSTRAINT "CodDailySettlement_riderId_fkey"
    FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "CodDailySettlement"
    ADD CONSTRAINT "CodDailySettlement_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "CodDiscrepancyReport" (
  "id" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "riderId" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "submissionId" TEXT,
  "orderNumber" TEXT NOT NULL DEFAULT '',
  "category" "CodDiscrepancyCategory" NOT NULL,
  "expectedAmount" DECIMAL(12,2),
  "actualAmount" DECIMAL(12,2),
  "explanation" TEXT NOT NULL,
  "evidenceStorageKey" TEXT NOT NULL DEFAULT '',
  "evidenceMimeType" TEXT NOT NULL DEFAULT '',
  "status" "CodDiscrepancyStatus" NOT NULL DEFAULT 'open',
  "adminNote" TEXT NOT NULL DEFAULT '',
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CodDiscrepancyReport_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CodDiscrepancyReport_reference_key"
  ON "CodDiscrepancyReport"("reference");
CREATE INDEX IF NOT EXISTS "CodDiscrepancyReport_orderNumber_idx"
  ON "CodDiscrepancyReport"("orderNumber");
CREATE INDEX IF NOT EXISTS "CodDiscrepancyReport_riderId_createdAt_idx"
  ON "CodDiscrepancyReport"("riderId", "createdAt");
CREATE INDEX IF NOT EXISTS "CodDiscrepancyReport_storeId_status_createdAt_idx"
  ON "CodDiscrepancyReport"("storeId", "status", "createdAt");

DO $$ BEGIN
  ALTER TABLE "CodDiscrepancyReport"
    ADD CONSTRAINT "CodDiscrepancyReport_reviewedById_fkey"
    FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "CodDiscrepancyReport"
    ADD CONSTRAINT "CodDiscrepancyReport_riderId_fkey"
    FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "CodDiscrepancyReport"
    ADD CONSTRAINT "CodDiscrepancyReport_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "CodDiscrepancyReport"
    ADD CONSTRAINT "CodDiscrepancyReport_submissionId_fkey"
    FOREIGN KEY ("submissionId") REFERENCES "CodCashSubmission"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "PickupRejection" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "riderId" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "packageId" TEXT NOT NULL DEFAULT '',
  "condition" TEXT NOT NULL DEFAULT '',
  "note" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PickupRejection_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "PickupRejection_orderId_createdAt_idx"
  ON "PickupRejection"("orderId", "createdAt");
CREATE INDEX IF NOT EXISTS "PickupRejection_riderId_createdAt_idx"
  ON "PickupRejection"("riderId", "createdAt");
CREATE INDEX IF NOT EXISTS "PickupRejection_storeId_createdAt_idx"
  ON "PickupRejection"("storeId", "createdAt");

DO $$ BEGIN
  ALTER TABLE "PickupRejection"
    ADD CONSTRAINT "PickupRejection_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "PickupRejection"
    ADD CONSTRAINT "PickupRejection_riderId_fkey"
    FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "PickupRejection"
    ADD CONSTRAINT "PickupRejection_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
