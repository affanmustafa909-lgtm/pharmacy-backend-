-- CreateEnum
CREATE TYPE "RiderPayMode" AS ENUM ('percent_delivery_fee', 'flat_per_delivery');

-- CreateEnum
CREATE TYPE "RiderLedgerKind" AS ENUM ('earning', 'bonus', 'deduction', 'payout');

-- CreateEnum
CREATE TYPE "RiderLedgerStatus" AS ENUM ('pending', 'paid', 'void');

-- CreateTable
CREATE TABLE "RiderPayRule" (
    "id" TEXT NOT NULL,
    "storeId" TEXT,
    "riderId" TEXT,
    "mode" "RiderPayMode" NOT NULL DEFAULT 'percent_delivery_fee',
    "value" DECIMAL(12,2) NOT NULL,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "note" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "RiderPayRule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "RiderLedgerEntry" (
    "id" TEXT NOT NULL,
    "riderId" TEXT NOT NULL,
    "storeId" TEXT,
    "orderId" TEXT,
    "orderNumber" TEXT NOT NULL DEFAULT '',
    "kind" "RiderLedgerKind" NOT NULL,
    "status" "RiderLedgerStatus" NOT NULL DEFAULT 'pending',
    "amount" DECIMAL(12,2) NOT NULL,
    "note" TEXT NOT NULL DEFAULT '',
    "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "RiderLedgerEntry_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "RiderPayRule_riderId_active_idx" ON "RiderPayRule"("riderId", "active");

-- CreateIndex
CREATE INDEX "RiderPayRule_storeId_active_idx" ON "RiderPayRule"("storeId", "active");

-- CreateIndex
CREATE UNIQUE INDEX "RiderLedgerEntry_orderId_key" ON "RiderLedgerEntry"("orderId");

-- CreateIndex
CREATE INDEX "RiderLedgerEntry_riderId_status_occurredAt_idx" ON "RiderLedgerEntry"("riderId", "status", "occurredAt");

-- CreateIndex
CREATE INDEX "RiderLedgerEntry_riderId_kind_occurredAt_idx" ON "RiderLedgerEntry"("riderId", "kind", "occurredAt");

-- CreateIndex
CREATE INDEX "RiderLedgerEntry_storeId_status_occurredAt_idx" ON "RiderLedgerEntry"("storeId", "status", "occurredAt");

-- AddForeignKey
ALTER TABLE "RiderPayRule" ADD CONSTRAINT "RiderPayRule_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "RiderLedgerEntry" ADD CONSTRAINT "RiderLedgerEntry_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Seed global default: rider earns 100% of customer delivery fee
INSERT INTO "RiderPayRule" ("id", "storeId", "riderId", "mode", "value", "active", "note", "createdAt", "updatedAt")
VALUES (
  'rider-pay-rule-global-default',
  NULL,
  NULL,
  'percent_delivery_fee',
  100.00,
  true,
  'Default: rider earns 100% of delivery fee',
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
);
