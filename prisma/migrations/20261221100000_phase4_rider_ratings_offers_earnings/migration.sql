-- Phase 4: Rider ratings, delivery offers, earnings ledger, and payouts.
-- Additive migration only; no production migration has been executed.

CREATE TYPE "RiderReviewStatus" AS ENUM ('published', 'hidden', 'removed');
CREATE TYPE "RiderDeliveryOfferStatus" AS ENUM ('pending', 'notified', 'accepted', 'rejected', 'expired', 'cancelled', 'reassigned');
CREATE TYPE "RiderEarningSource" AS ENUM ('delivery_fee', 'bonus', 'deduction', 'adjustment', 'reversal');
CREATE TYPE "RiderEarningStatus" AS ENUM ('pending', 'approved', 'payable', 'paid', 'reversed');
CREATE TYPE "RiderPayoutStatus" AS ENUM ('pending', 'approved', 'paid', 'reversed', 'rejected');

CREATE TABLE "RiderReview" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "riderId" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "rating" INTEGER NOT NULL,
  "comment" TEXT NOT NULL DEFAULT '',
  "status" "RiderReviewStatus" NOT NULL DEFAULT 'published',
  "moderatedById" TEXT,
  "moderationNote" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "RiderReview_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "RiderReview_rating_check" CHECK ("rating" >= 1 AND "rating" <= 5)
);

CREATE UNIQUE INDEX "RiderReview_orderId_key" ON "RiderReview"("orderId");
CREATE INDEX "RiderReview_riderId_status_createdAt_idx" ON "RiderReview"("riderId", "status", "createdAt");
CREATE INDEX "RiderReview_storeId_createdAt_idx" ON "RiderReview"("storeId", "createdAt");
CREATE INDEX "RiderReview_customerId_createdAt_idx" ON "RiderReview"("customerId", "createdAt");

ALTER TABLE "RiderReview" ADD CONSTRAINT "RiderReview_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RiderReview" ADD CONSTRAINT "RiderReview_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderReview" ADD CONSTRAINT "RiderReview_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RiderReview" ADD CONSTRAINT "RiderReview_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RiderReview" ADD CONSTRAINT "RiderReview_moderatedById_fkey" FOREIGN KEY ("moderatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "RiderDeliveryOffer" (
  "id" TEXT NOT NULL,
  "orderId" TEXT NOT NULL,
  "riderId" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "status" "RiderDeliveryOfferStatus" NOT NULL DEFAULT 'pending',
  "notifiedAt" TIMESTAMP(3),
  "acceptedAt" TIMESTAMP(3),
  "rejectedAt" TIMESTAMP(3),
  "expiredAt" TIMESTAMP(3),
  "cancelledAt" TIMESTAMP(3),
  "reassignedAt" TIMESTAMP(3),
  "expiresAt" TIMESTAMP(3) NOT NULL,
  "responseNote" TEXT NOT NULL DEFAULT '',
  "version" INTEGER NOT NULL DEFAULT 0,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  "userId" TEXT,
  CONSTRAINT "RiderDeliveryOffer_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RiderDeliveryOffer_orderId_riderId_key" ON "RiderDeliveryOffer"("orderId", "riderId");
CREATE INDEX "RiderDeliveryOffer_riderId_status_createdAt_idx" ON "RiderDeliveryOffer"("riderId", "status", "createdAt");
CREATE INDEX "RiderDeliveryOffer_storeId_status_expiresAt_idx" ON "RiderDeliveryOffer"("storeId", "status", "expiresAt");
CREATE INDEX "RiderDeliveryOffer_orderId_status_idx" ON "RiderDeliveryOffer"("orderId", "status");
CREATE UNIQUE INDEX "RiderDeliveryOffer_one_active_per_order_idx"
  ON "RiderDeliveryOffer"("orderId")
  WHERE "status" IN ('pending', 'notified');

ALTER TABLE "RiderDeliveryOffer" ADD CONSTRAINT "RiderDeliveryOffer_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RiderDeliveryOffer" ADD CONSTRAINT "RiderDeliveryOffer_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderDeliveryOffer" ADD CONSTRAINT "RiderDeliveryOffer_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RiderDeliveryOffer" ADD CONSTRAINT "RiderDeliveryOffer_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "RiderDeliveryOfferEvent" (
  "id" TEXT NOT NULL,
  "offerId" TEXT NOT NULL,
  "type" "RiderDeliveryOfferStatus" NOT NULL,
  "note" TEXT NOT NULL DEFAULT '',
  "actorId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RiderDeliveryOfferEvent_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RiderDeliveryOfferEvent_offerId_createdAt_idx" ON "RiderDeliveryOfferEvent"("offerId", "createdAt");
ALTER TABLE "RiderDeliveryOfferEvent" ADD CONSTRAINT "RiderDeliveryOfferEvent_offerId_fkey" FOREIGN KEY ("offerId") REFERENCES "RiderDeliveryOffer"("id") ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "RiderEarningLedger" (
  "id" TEXT NOT NULL,
  "riderId" TEXT NOT NULL,
  "orderId" TEXT,
  "storeId" TEXT NOT NULL,
  "source" "RiderEarningSource" NOT NULL,
  "status" "RiderEarningStatus" NOT NULL DEFAULT 'pending',
  "currency" TEXT NOT NULL DEFAULT 'PKR',
  "grossAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "commissionAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "bonusAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "deductionAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "adjustmentAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "netAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "referenceKey" TEXT NOT NULL,
  "note" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "approvedAt" TIMESTAMP(3),
  "payableAt" TIMESTAMP(3),
  "paidAt" TIMESTAMP(3),
  "reversedAt" TIMESTAMP(3),
  "payoutId" TEXT,
  "userId" TEXT,
  CONSTRAINT "RiderEarningLedger_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "RiderEarningLedger_referenceKey_key" ON "RiderEarningLedger"("referenceKey");
CREATE INDEX "RiderEarningLedger_riderId_status_createdAt_idx" ON "RiderEarningLedger"("riderId", "status", "createdAt");
CREATE INDEX "RiderEarningLedger_storeId_status_createdAt_idx" ON "RiderEarningLedger"("storeId", "status", "createdAt");
CREATE INDEX "RiderEarningLedger_orderId_idx" ON "RiderEarningLedger"("orderId");

ALTER TABLE "RiderEarningLedger" ADD CONSTRAINT "RiderEarningLedger_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderEarningLedger" ADD CONSTRAINT "RiderEarningLedger_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "RiderEarningLedger" ADD CONSTRAINT "RiderEarningLedger_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderEarningLedger" ADD CONSTRAINT "RiderEarningLedger_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "RiderPayout" (
  "id" TEXT NOT NULL,
  "riderId" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "status" "RiderPayoutStatus" NOT NULL DEFAULT 'pending',
  "currency" TEXT NOT NULL DEFAULT 'PKR',
  "amount" DECIMAL(12,2) NOT NULL,
  "method" TEXT NOT NULL DEFAULT '',
  "reference" TEXT NOT NULL DEFAULT '',
  "note" TEXT NOT NULL DEFAULT '',
  "approvedById" TEXT,
  "paidById" TEXT,
  "approvedAt" TIMESTAMP(3),
  "paidAt" TIMESTAMP(3),
  "reversedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "RiderPayout_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "RiderPayout_riderId_status_createdAt_idx" ON "RiderPayout"("riderId", "status", "createdAt");
CREATE INDEX "RiderPayout_storeId_status_createdAt_idx" ON "RiderPayout"("storeId", "status", "createdAt");
CREATE INDEX "RiderPayout_reference_idx" ON "RiderPayout"("reference");
CREATE UNIQUE INDEX "RiderPayout_payment_reference_key"
  ON "RiderPayout"("reference")
  WHERE "reference" <> '';

ALTER TABLE "RiderPayout" ADD CONSTRAINT "RiderPayout_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderPayout" ADD CONSTRAINT "RiderPayout_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "RiderPayout" ADD CONSTRAINT "RiderPayout_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "RiderPayout" ADD CONSTRAINT "RiderPayout_paidById_fkey" FOREIGN KEY ("paidById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "RiderEarningLedger" ADD CONSTRAINT "RiderEarningLedger_payoutId_fkey" FOREIGN KEY ("payoutId") REFERENCES "RiderPayout"("id") ON DELETE SET NULL ON UPDATE CASCADE;
