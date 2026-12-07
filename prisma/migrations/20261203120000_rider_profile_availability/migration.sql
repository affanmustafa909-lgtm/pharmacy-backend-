-- Additive rider profile / availability fields (no data wipe).
ALTER TABLE "Rider" ADD COLUMN IF NOT EXISTS "isOnline" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Rider" ADD COLUMN IF NOT EXISTS "address" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Rider" ADD COLUMN IF NOT EXISTS "vehicleRegistration" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Rider" ADD COLUMN IF NOT EXISTS "emergencyContact" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Rider" ADD COLUMN IF NOT EXISTS "emergencyPhone" TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS "Rider_isOnline_active_idx" ON "Rider"("isOnline", "active");
