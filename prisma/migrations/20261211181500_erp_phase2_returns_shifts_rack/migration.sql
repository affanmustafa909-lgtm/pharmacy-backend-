-- Safe additive Phase 2 ERP migration (Rack location, Sales Returns, Cash Shifts)
ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "rackLocation" TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS "SalesReturn" (
    "id" TEXT NOT NULL,
    "returnNumber" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "processedById" TEXT,
    "reason" TEXT NOT NULL DEFAULT '',
    "refundAmount" DECIMAL(12,2) NOT NULL,
    "restocked" BOOLEAN NOT NULL DEFAULT true,
    "items" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SalesReturn_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "SalesReturn_returnNumber_key" ON "SalesReturn"("returnNumber");
CREATE INDEX IF NOT EXISTS "SalesReturn_storeId_createdAt_idx" ON "SalesReturn"("storeId", "createdAt");
CREATE INDEX IF NOT EXISTS "SalesReturn_orderId_idx" ON "SalesReturn"("orderId");
CREATE INDEX IF NOT EXISTS "SalesReturn_orderNumber_idx" ON "SalesReturn"("orderNumber");

CREATE TABLE IF NOT EXISTS "CashShift" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "openedById" TEXT,
    "closedById" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "openingCash" DECIMAL(12,2) NOT NULL,
    "cashSales" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "refundsTotal" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "expectedCash" DECIMAL(12,2) NOT NULL DEFAULT 0,
    "countedCash" DECIMAL(12,2),
    "variance" DECIMAL(12,2),
    "notes" TEXT NOT NULL DEFAULT '',
    "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "CashShift_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "CashShift_storeId_status_idx" ON "CashShift"("storeId", "status");
CREATE INDEX IF NOT EXISTS "CashShift_storeId_openedAt_idx" ON "CashShift"("storeId", "openedAt");
