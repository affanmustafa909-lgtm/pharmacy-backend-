-- CreateTable
CREATE TABLE "DeliveryParcel" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "currentRiderId" TEXT,
    "state" TEXT NOT NULL DEFAULT 'at_pharmacy',
    "pickedUpAt" TIMESTAMP(3),
    "closedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "DeliveryParcel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParcelHandover" (
    "id" TEXT NOT NULL,
    "parcelId" TEXT NOT NULL,
    "fromRiderId" TEXT NOT NULL,
    "toRiderId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "fromConfirmedAt" TIMESTAMP(3),
    "toConfirmedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParcelHandover_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ParcelCustodyEvent" (
    "id" TEXT NOT NULL,
    "parcelId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fromRiderId" TEXT,
    "toRiderId" TEXT,
    "reason" TEXT NOT NULL DEFAULT '',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParcelCustodyEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "DeliveryParcel_orderId_key" ON "DeliveryParcel"("orderId");

-- CreateIndex
CREATE INDEX "DeliveryParcel_currentRiderId_state_idx" ON "DeliveryParcel"("currentRiderId", "state");

-- CreateIndex
CREATE INDEX "ParcelHandover_parcelId_status_idx" ON "ParcelHandover"("parcelId", "status");

-- CreateIndex
CREATE INDEX "ParcelHandover_toRiderId_status_idx" ON "ParcelHandover"("toRiderId", "status");

-- CreateIndex
CREATE INDEX "ParcelCustodyEvent_parcelId_createdAt_idx" ON "ParcelCustodyEvent"("parcelId", "createdAt");

-- AddForeignKey
ALTER TABLE "DeliveryParcel" ADD CONSTRAINT "DeliveryParcel_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "DeliveryParcel" ADD CONSTRAINT "DeliveryParcel_currentRiderId_fkey" FOREIGN KEY ("currentRiderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ParcelHandover" ADD CONSTRAINT "ParcelHandover_parcelId_fkey" FOREIGN KEY ("parcelId") REFERENCES "DeliveryParcel"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ParcelHandover" ADD CONSTRAINT "ParcelHandover_fromRiderId_fkey" FOREIGN KEY ("fromRiderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ParcelHandover" ADD CONSTRAINT "ParcelHandover_toRiderId_fkey" FOREIGN KEY ("toRiderId") REFERENCES "Rider"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ParcelCustodyEvent" ADD CONSTRAINT "ParcelCustodyEvent_parcelId_fkey" FOREIGN KEY ("parcelId") REFERENCES "DeliveryParcel"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- An order can have only one outstanding transfer at a time.
CREATE UNIQUE INDEX "ParcelHandover_one_pending" ON "ParcelHandover"("parcelId") WHERE "status" = 'pending';

-- Assignment does not establish physical custody. Fail on any unexpected
-- collision instead of skipping or overwriting a parcel.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM "DeliveryParcel" p
    JOIN "Order" o ON p."id" = 'legacy-parcel-' || o."id" OR p."orderId" = o."id"
    WHERE o."status" = 'out_for_delivery' AND o."riderId" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'Legacy parcel identity collision; review before migration';
  END IF;
END $$;

INSERT INTO "DeliveryParcel" ("id", "orderId", "currentRiderId", "state", "pickedUpAt", "updatedAt")
SELECT 'legacy-parcel-' || "id", "id", NULL, 'assigned_unverified', NULL, CURRENT_TIMESTAMP
FROM "Order"
WHERE "status" = 'out_for_delivery' AND "riderId" IS NOT NULL;

-- Existing evidence has no content hash and remains unchanged.
ALTER TABLE "DeliveryProof" ADD COLUMN "contentHash" TEXT;
CREATE UNIQUE INDEX "DeliveryProof_orderId_kind_contentHash_key"
  ON "DeliveryProof"("orderId", "kind", "contentHash");
