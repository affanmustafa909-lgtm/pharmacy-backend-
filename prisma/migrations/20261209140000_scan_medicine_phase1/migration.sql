-- Phase 1 Smart Medicine Scanner: Medicine identity, pending intake, scan history.
-- Additive only — does not modify or delete existing Product rows.

DO $$ BEGIN
  CREATE TYPE "ScanMethod" AS ENUM ('barcode', 'ocr', 'vision', 'manual');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "ScanResultStatus" AS ENUM ('exact', 'possible', 'unidentified', 'pending_review', 'failed');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "PendingMedicineStatus" AS ENUM ('pending', 'needs_review', 'approved', 'rejected', 'linked');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "Medicine" (
  "id" TEXT NOT NULL,
  "canonicalName" TEXT NOT NULL,
  "genericName" TEXT NOT NULL DEFAULT '',
  "brand" TEXT NOT NULL DEFAULT '',
  "manufacturer" TEXT NOT NULL DEFAULT '',
  "strength" TEXT NOT NULL DEFAULT '',
  "dosageForm" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Medicine_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "Medicine_canonicalName_idx" ON "Medicine"("canonicalName");
CREATE INDEX IF NOT EXISTS "Medicine_genericName_idx" ON "Medicine"("genericName");
CREATE INDEX IF NOT EXISTS "Medicine_brand_idx" ON "Medicine"("brand");

ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "medicineId" TEXT;

DO $$ BEGIN
  ALTER TABLE "Product" ADD CONSTRAINT "Product_medicineId_fkey"
    FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE INDEX IF NOT EXISTS "Product_medicineId_idx" ON "Product"("medicineId");

CREATE TABLE IF NOT EXISTS "PendingMedicine" (
  "id" TEXT NOT NULL,
  "status" "PendingMedicineStatus" NOT NULL DEFAULT 'pending',
  "barcode" TEXT,
  "nameHint" TEXT NOT NULL DEFAULT '',
  "brandHint" TEXT NOT NULL DEFAULT '',
  "genericHint" TEXT NOT NULL DEFAULT '',
  "strengthHint" TEXT NOT NULL DEFAULT '',
  "formHint" TEXT NOT NULL DEFAULT '',
  "manufacturerHint" TEXT NOT NULL DEFAULT '',
  "packSizeHint" TEXT NOT NULL DEFAULT '',
  "ocrText" TEXT NOT NULL DEFAULT '',
  "imageUrl" TEXT NOT NULL DEFAULT '',
  "imageHash" TEXT NOT NULL DEFAULT '',
  "fingerprint" TEXT NOT NULL,
  "missingFields" JSONB NOT NULL DEFAULT '[]',
  "sourceRefs" JSONB NOT NULL DEFAULT '{}',
  "linkedMedicineId" TEXT,
  "uncertainDuplicateOfId" TEXT,
  "createdByCustomerId" TEXT,
  "storeId" TEXT,
  "reviewerId" TEXT,
  "reviewNotes" TEXT NOT NULL DEFAULT '',
  "reviewedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PendingMedicine_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "PendingMedicine_fingerprint_key" ON "PendingMedicine"("fingerprint");
CREATE INDEX IF NOT EXISTS "PendingMedicine_status_createdAt_idx" ON "PendingMedicine"("status", "createdAt");
CREATE INDEX IF NOT EXISTS "PendingMedicine_barcode_idx" ON "PendingMedicine"("barcode");
CREATE INDEX IF NOT EXISTS "PendingMedicine_createdByCustomerId_idx" ON "PendingMedicine"("createdByCustomerId");

DO $$ BEGIN
  ALTER TABLE "PendingMedicine" ADD CONSTRAINT "PendingMedicine_linkedMedicineId_fkey"
    FOREIGN KEY ("linkedMedicineId") REFERENCES "Medicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "PendingMedicine" ADD CONSTRAINT "PendingMedicine_uncertainDuplicateOfId_fkey"
    FOREIGN KEY ("uncertainDuplicateOfId") REFERENCES "PendingMedicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "PendingMedicine" ADD CONSTRAINT "PendingMedicine_createdByCustomerId_fkey"
    FOREIGN KEY ("createdByCustomerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "PendingMedicine" ADD CONSTRAINT "PendingMedicine_reviewerId_fkey"
    FOREIGN KEY ("reviewerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "ScanHistory" (
  "id" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "method" "ScanMethod" NOT NULL,
  "barcode" TEXT,
  "queryText" TEXT NOT NULL DEFAULT '',
  "ocrTextPreview" TEXT NOT NULL DEFAULT '',
  "imageUrl" TEXT NOT NULL DEFAULT '',
  "status" "ScanResultStatus" NOT NULL,
  "matchLabel" TEXT NOT NULL DEFAULT '',
  "productId" TEXT,
  "medicineId" TEXT,
  "pendingMedicineId" TEXT,
  "storeId" TEXT,
  "meta" JSONB NOT NULL DEFAULT '{}',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ScanHistory_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ScanHistory_customerId_createdAt_idx" ON "ScanHistory"("customerId", "createdAt");
CREATE INDEX IF NOT EXISTS "ScanHistory_status_idx" ON "ScanHistory"("status");
CREATE INDEX IF NOT EXISTS "ScanHistory_productId_idx" ON "ScanHistory"("productId");

DO $$ BEGIN
  ALTER TABLE "ScanHistory" ADD CONSTRAINT "ScanHistory_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "ScanHistory" ADD CONSTRAINT "ScanHistory_productId_fkey"
    FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "ScanHistory" ADD CONSTRAINT "ScanHistory_medicineId_fkey"
    FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "ScanHistory" ADD CONSTRAINT "ScanHistory_pendingMedicineId_fkey"
    FOREIGN KEY ("pendingMedicineId") REFERENCES "PendingMedicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
