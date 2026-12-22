-- CreateEnum
CREATE TYPE "SubscriptionFrequency" AS ENUM ('weekly', 'monthly');

-- CreateEnum
CREATE TYPE "SubscriptionStatus" AS ENUM ('active', 'paused', 'cancelled');

-- CreateEnum
CREATE TYPE "RefillRequestStatus" AS ENUM ('pending_approval', 'approved', 'rejected', 'ordered', 'cancelled');

-- CreateTable
CREATE TABLE "MedicineSubscription" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "name" TEXT NOT NULL DEFAULT 'Medicine subscription',
    "frequency" "SubscriptionFrequency" NOT NULL,
    "status" "SubscriptionStatus" NOT NULL DEFAULT 'active',
    "addressId" TEXT,
    "nextRefillAt" TIMESTAMP(3) NOT NULL,
    "lastRefillAt" TIMESTAMP(3),
    "pausedAt" TIMESTAMP(3),
    "cancelledAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MedicineSubscription_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MedicineSubscriptionItem" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "quantity" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MedicineSubscriptionItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SubscriptionRefillRequest" (
    "id" TEXT NOT NULL,
    "subscriptionId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "status" "RefillRequestStatus" NOT NULL DEFAULT 'pending_approval',
    "dueAt" TIMESTAMP(3) NOT NULL,
    "addressId" TEXT,
    "itemsJson" JSONB NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "rejectedAt" TIMESTAMP(3),
    "orderedAt" TIMESTAMP(3),
    "orderNumber" TEXT NOT NULL DEFAULT '',
    "checkoutGroupId" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "SubscriptionRefillRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MedicineSubscription_customerId_status_idx" ON "MedicineSubscription"("customerId", "status");

-- CreateIndex
CREATE INDEX "MedicineSubscription_status_nextRefillAt_idx" ON "MedicineSubscription"("status", "nextRefillAt");

-- CreateIndex
CREATE INDEX "MedicineSubscriptionItem_productId_idx" ON "MedicineSubscriptionItem"("productId");

-- CreateIndex
CREATE UNIQUE INDEX "MedicineSubscriptionItem_subscriptionId_productId_key" ON "MedicineSubscriptionItem"("subscriptionId", "productId");

-- CreateIndex
CREATE INDEX "SubscriptionRefillRequest_customerId_status_createdAt_idx" ON "SubscriptionRefillRequest"("customerId", "status", "createdAt");

-- CreateIndex
CREATE INDEX "SubscriptionRefillRequest_subscriptionId_createdAt_idx" ON "SubscriptionRefillRequest"("subscriptionId", "createdAt");

-- One open refill per subscription so the scheduler cannot create duplicates.
CREATE UNIQUE INDEX "SubscriptionRefillRequest_one_open_per_subscription_idx"
ON "SubscriptionRefillRequest" ("subscriptionId")
WHERE "status" IN ('pending_approval', 'approved');

-- AddForeignKey
ALTER TABLE "MedicineSubscription" ADD CONSTRAINT "MedicineSubscription_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MedicineSubscription" ADD CONSTRAINT "MedicineSubscription_addressId_fkey" FOREIGN KEY ("addressId") REFERENCES "CustomerAddress"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MedicineSubscriptionItem" ADD CONSTRAINT "MedicineSubscriptionItem_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "MedicineSubscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MedicineSubscriptionItem" ADD CONSTRAINT "MedicineSubscriptionItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionRefillRequest" ADD CONSTRAINT "SubscriptionRefillRequest_subscriptionId_fkey" FOREIGN KEY ("subscriptionId") REFERENCES "MedicineSubscription"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SubscriptionRefillRequest" ADD CONSTRAINT "SubscriptionRefillRequest_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
