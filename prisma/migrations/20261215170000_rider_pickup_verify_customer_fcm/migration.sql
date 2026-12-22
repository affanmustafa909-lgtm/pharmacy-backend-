-- Rider pickup barcode verification + Customer FCM device tokens
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "pickupVerifiedAt" TIMESTAMP(3);
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "pickupVerifiedCodeNorm" TEXT NOT NULL DEFAULT '';
ALTER TABLE "Order" ADD COLUMN IF NOT EXISTS "pickupVerifiedByRiderId" TEXT;

CREATE TABLE IF NOT EXISTS "CustomerDeviceToken" (
  "id" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "token" TEXT NOT NULL,
  "platform" TEXT NOT NULL DEFAULT 'android',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CustomerDeviceToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CustomerDeviceToken_token_key" ON "CustomerDeviceToken"("token");
CREATE INDEX IF NOT EXISTS "CustomerDeviceToken_customerId_idx" ON "CustomerDeviceToken"("customerId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'CustomerDeviceToken_customerId_fkey'
  ) THEN
    ALTER TABLE "CustomerDeviceToken"
      ADD CONSTRAINT "CustomerDeviceToken_customerId_fkey"
      FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
