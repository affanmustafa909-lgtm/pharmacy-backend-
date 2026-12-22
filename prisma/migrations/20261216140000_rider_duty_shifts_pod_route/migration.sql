-- Rider duty shifts / schedules, POD evidence metadata, failed delivery status

CREATE TYPE "OrderStatus_new" AS ENUM (
  'placed',
  'preparing',
  'ready_for_pickup',
  'collected',
  'out_for_delivery',
  'delivered',
  'delivery_failed',
  'cancelled'
);

ALTER TABLE "Order" ALTER COLUMN "status" DROP DEFAULT;
ALTER TABLE "Order" ALTER COLUMN "status" TYPE "OrderStatus_new" USING ("status"::text::"OrderStatus_new");
ALTER TABLE "Order" ALTER COLUMN "status" SET DEFAULT 'placed'::"OrderStatus_new";
DROP TYPE "OrderStatus";
ALTER TYPE "OrderStatus_new" RENAME TO "OrderStatus";

CREATE TYPE "RiderDutyShiftStatus" AS ENUM ('active', 'on_break', 'completed');
CREATE TYPE "RiderScheduleStatus" AS ENUM ('scheduled', 'cancelled');

CREATE TABLE "RiderDutySchedule" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "riderId" TEXT NOT NULL,
    "startsAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3) NOT NULL,
    "notes" TEXT NOT NULL DEFAULT '',
    "status" "RiderScheduleStatus" NOT NULL DEFAULT 'scheduled',
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RiderDutySchedule_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RiderDutyShift" (
    "id" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "riderId" TEXT NOT NULL,
    "scheduleId" TEXT,
    "status" "RiderDutyShiftStatus" NOT NULL DEFAULT 'active',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "breakStartedAt" TIMESTAMP(3),
    "totalBreakMs" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "RiderDutyShift_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "RiderDutyBreak" (
    "id" TEXT NOT NULL,
    "shiftId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    CONSTRAINT "RiderDutyBreak_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "RiderDutySchedule_storeId_startsAt_idx" ON "RiderDutySchedule"("storeId", "startsAt");
CREATE INDEX "RiderDutySchedule_riderId_startsAt_idx" ON "RiderDutySchedule"("riderId", "startsAt");
CREATE INDEX "RiderDutySchedule_status_startsAt_idx" ON "RiderDutySchedule"("status", "startsAt");
CREATE INDEX "RiderDutyShift_riderId_status_idx" ON "RiderDutyShift"("riderId", "status");
CREATE INDEX "RiderDutyShift_storeId_status_startedAt_idx" ON "RiderDutyShift"("storeId", "status", "startedAt");
CREATE INDEX "RiderDutyShift_scheduleId_idx" ON "RiderDutyShift"("scheduleId");
CREATE INDEX "RiderDutyBreak_shiftId_startedAt_idx" ON "RiderDutyBreak"("shiftId", "startedAt");

ALTER TABLE "RiderDutySchedule" ADD CONSTRAINT "RiderDutySchedule_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RiderDutySchedule" ADD CONSTRAINT "RiderDutySchedule_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RiderDutyShift" ADD CONSTRAINT "RiderDutyShift_storeId_fkey" FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RiderDutyShift" ADD CONSTRAINT "RiderDutyShift_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "RiderDutyShift" ADD CONSTRAINT "RiderDutyShift_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "RiderDutySchedule"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "RiderDutyBreak" ADD CONSTRAINT "RiderDutyBreak_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "RiderDutyShift"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "podLat" DOUBLE PRECISION;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "podLng" DOUBLE PRECISION;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "podGpsVerified" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "podGpsDistanceM" DOUBLE PRECISION;
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "deliveryFailedAt" TIMESTAMP(3);
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "deliveryFailReason" TEXT NOT NULL DEFAULT '';

ALTER TABLE "DeliveryProof" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'photo';
ALTER TABLE "DeliveryProof" ADD COLUMN IF NOT EXISTS "lat" DOUBLE PRECISION;
ALTER TABLE "DeliveryProof" ADD COLUMN IF NOT EXISTS "lng" DOUBLE PRECISION;
ALTER TABLE "DeliveryProof" ADD COLUMN IF NOT EXISTS "gpsVerified" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "DeliveryProof" ADD COLUMN IF NOT EXISTS "gpsDistanceM" DOUBLE PRECISION;
ALTER TABLE "DeliveryProof" ADD COLUMN IF NOT EXISTS "note" TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS "DeliveryProof_orderId_kind_idx" ON "DeliveryProof"("orderId", "kind");
