-- Phase 2 Admin Scanner: pending status extensions, info reports, assistance requests.

DO $$ BEGIN
  ALTER TYPE "PendingMedicineStatus" ADD VALUE 'under_review';
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TYPE "PendingMedicineStatus" ADD VALUE 'needs_information';
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "MedicineReportStatus" AS ENUM ('open', 'investigating', 'resolved', 'rejected', 'needs_information');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "ScannerAssistanceStatus" AS ENUM ('open', 'assigned', 'in_progress', 'waiting_customer', 'resolved', 'closed');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "MedicineInfoReport" (
  "id" TEXT NOT NULL,
  "status" "MedicineReportStatus" NOT NULL DEFAULT 'open',
  "category" TEXT NOT NULL,
  "description" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "productId" TEXT,
  "medicineId" TEXT,
  "pendingMedicineId" TEXT,
  "scanHistoryId" TEXT,
  "fingerprint" TEXT NOT NULL DEFAULT '',
  "reviewerId" TEXT,
  "resolutionNotes" TEXT NOT NULL DEFAULT '',
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MedicineInfoReport_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "MedicineInfoReport_status_createdAt_idx" ON "MedicineInfoReport"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "MedicineInfoReport_customerId_createdAt_idx" ON "MedicineInfoReport"("customerId", "createdAt");
CREATE INDEX IF NOT EXISTS "MedicineInfoReport_fingerprint_idx" ON "MedicineInfoReport"("fingerprint");
CREATE INDEX IF NOT EXISTS "MedicineInfoReport_productId_idx" ON "MedicineInfoReport"("productId");

DO $$ BEGIN
  ALTER TABLE "MedicineInfoReport" ADD CONSTRAINT "MedicineInfoReport_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "MedicineInfoReport" ADD CONSTRAINT "MedicineInfoReport_medicineId_fkey"
    FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "MedicineInfoReport" ADD CONSTRAINT "MedicineInfoReport_pendingMedicineId_fkey"
    FOREIGN KEY ("pendingMedicineId") REFERENCES "PendingMedicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "MedicineInfoReport" ADD CONSTRAINT "MedicineInfoReport_reviewerId_fkey"
    FOREIGN KEY ("reviewerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "ScannerAssistanceRequest" (
  "id" TEXT NOT NULL,
  "status" "ScannerAssistanceStatus" NOT NULL DEFAULT 'open',
  "question" TEXT NOT NULL,
  "context" TEXT NOT NULL DEFAULT '',
  "customerId" TEXT NOT NULL,
  "storeId" TEXT,
  "threadId" TEXT,
  "productId" TEXT,
  "medicineId" TEXT,
  "pendingMedicineId" TEXT,
  "scanHistoryId" TEXT,
  "assignedToId" TEXT,
  "resolutionNotes" TEXT NOT NULL DEFAULT '',
  "resolvedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ScannerAssistanceRequest_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ScannerAssistanceRequest_status_createdAt_idx" ON "ScannerAssistanceRequest"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "ScannerAssistanceRequest_customerId_createdAt_idx" ON "ScannerAssistanceRequest"("customerId", "createdAt");
CREATE INDEX IF NOT EXISTS "ScannerAssistanceRequest_storeId_idx" ON "ScannerAssistanceRequest"("storeId");
CREATE INDEX IF NOT EXISTS "ScannerAssistanceRequest_threadId_idx" ON "ScannerAssistanceRequest"("threadId");

DO $$ BEGIN
  ALTER TABLE "ScannerAssistanceRequest" ADD CONSTRAINT "ScannerAssistanceRequest_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "ScannerAssistanceRequest" ADD CONSTRAINT "ScannerAssistanceRequest_medicineId_fkey"
    FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "ScannerAssistanceRequest" ADD CONSTRAINT "ScannerAssistanceRequest_pendingMedicineId_fkey"
    FOREIGN KEY ("pendingMedicineId") REFERENCES "PendingMedicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "ScannerAssistanceRequest" ADD CONSTRAINT "ScannerAssistanceRequest_assignedToId_fkey"
    FOREIGN KEY ("assignedToId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
