-- Additive COD cash submission, reconciliation, OTP fields, and delivery proof.

CREATE TYPE "CodSubmissionStatus" AS ENUM ('pending', 'reconciled', 'rejected');
CREATE TYPE "CodReconciliationStatus" AS ENUM ('matched', 'discrepancy', 'rejected');

ALTER TABLE "Order"
  ADD COLUMN IF NOT EXISTS "deliveryOtpHash" TEXT,
  ADD COLUMN IF NOT EXISTS "deliveryOtpExpiresAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deliveryOtpAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "deliveryOtpVerifiedAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deliveryOtpSentAt" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "deliveredAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "CodCashSubmission" (
  "id" TEXT NOT NULL,
  "reference" TEXT NOT NULL,
  "riderId" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "amount" DECIMAL(12,2) NOT NULL,
  "status" "CodSubmissionStatus" NOT NULL DEFAULT 'pending',
  "note" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CodCashSubmission_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CodCashSubmission_reference_key" ON "CodCashSubmission"("reference");
CREATE INDEX IF NOT EXISTS "CodCashSubmission_riderId_createdAt_idx" ON "CodCashSubmission"("riderId", "createdAt");
CREATE INDEX IF NOT EXISTS "CodCashSubmission_storeId_status_createdAt_idx" ON "CodCashSubmission"("storeId", "status", "createdAt");

CREATE TABLE IF NOT EXISTS "CodCashSubmissionItem" (
  "id" TEXT NOT NULL,
  "submissionId" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "collectedAmount" DECIMAL(12,2) NOT NULL,
  "orderNumber" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CodCashSubmissionItem_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CodCashSubmissionItem_orderId_key" ON "CodCashSubmissionItem"("orderId");
CREATE INDEX IF NOT EXISTS "CodCashSubmissionItem_submissionId_idx" ON "CodCashSubmissionItem"("submissionId");

CREATE TABLE IF NOT EXISTS "CodReconciliation" (
  "id" TEXT NOT NULL,
  "submissionId" TEXT NOT NULL,
  "adminId" TEXT NOT NULL,
  "verifiedAmount" DECIMAL(12,2) NOT NULL,
  "discrepancy" DECIMAL(12,2) NOT NULL,
  "status" "CodReconciliationStatus" NOT NULL,
  "note" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CodReconciliation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CodReconciliation_submissionId_key" ON "CodReconciliation"("submissionId");
CREATE INDEX IF NOT EXISTS "CodReconciliation_adminId_createdAt_idx" ON "CodReconciliation"("adminId", "createdAt");

CREATE TABLE IF NOT EXISTS "DeliveryProof" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "riderId" TEXT NOT NULL,
  "storageKey" TEXT NOT NULL,
  "mimeType" TEXT NOT NULL DEFAULT 'image/jpeg',
  "byteSize" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DeliveryProof_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "DeliveryProof_orderId_createdAt_idx" ON "DeliveryProof"("orderId", "createdAt");
CREATE INDEX IF NOT EXISTS "DeliveryProof_riderId_createdAt_idx" ON "DeliveryProof"("riderId", "createdAt");

DO $$ BEGIN
  ALTER TABLE "CodCashSubmission" ADD CONSTRAINT "CodCashSubmission_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "CodCashSubmission" ADD CONSTRAINT "CodCashSubmission_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "CodCashSubmissionItem" ADD CONSTRAINT "CodCashSubmissionItem_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "CodCashSubmission"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "CodCashSubmissionItem" ADD CONSTRAINT "CodCashSubmissionItem_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "CodReconciliation" ADD CONSTRAINT "CodReconciliation_submissionId_fkey" FOREIGN KEY ("submissionId") REFERENCES "CodCashSubmission"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "CodReconciliation" ADD CONSTRAINT "CodReconciliation_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "DeliveryProof" ADD CONSTRAINT "DeliveryProof_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE "DeliveryProof" ADD CONSTRAINT "DeliveryProof_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
