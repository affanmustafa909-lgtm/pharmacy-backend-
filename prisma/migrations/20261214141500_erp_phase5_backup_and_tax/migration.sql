-- AlterTable
ALTER TABLE "Order" ADD COLUMN "taxRate" DECIMAL(5,2), ADD COLUMN "taxAmount" DECIMAL(12,2);

-- AlterTable
ALTER TABLE "PurchaseInvoice" ADD COLUMN "taxRate" DECIMAL(5,2), ADD COLUMN "taxAmount" DECIMAL(12,2);

-- AlterTable
ALTER TABLE "SalesReturn" ADD COLUMN "taxRate" DECIMAL(5,2), ADD COLUMN "taxAmount" DECIMAL(12,2);

-- CreateTable
CREATE TABLE "BackupRecord" (
    "id" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "backupType" TEXT NOT NULL DEFAULT 'pg_dump',
    "sizeBytes" INTEGER NOT NULL DEFAULT 0,
    "sha256" TEXT NOT NULL DEFAULT '',
    "status" TEXT NOT NULL DEFAULT 'completed',
    "tableCount" INTEGER NOT NULL DEFAULT 0,
    "storageDir" TEXT NOT NULL DEFAULT 'private-backups',
    "notes" TEXT NOT NULL DEFAULT '',
    "createdById" TEXT,
    "createdByEmail" TEXT NOT NULL DEFAULT '',
    "verifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "BackupRecord_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "BackupRecord_filename_key" ON "BackupRecord"("filename");
CREATE INDEX "BackupRecord_createdAt_idx" ON "BackupRecord"("createdAt");
