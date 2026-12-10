-- Additive: FCM device tokens for rider push notifications
CREATE TABLE IF NOT EXISTS "RiderDeviceToken" (
  "id" TEXT NOT NULL,
  "riderId" TEXT NOT NULL,
  "token" TEXT NOT NULL,
  "platform" TEXT NOT NULL DEFAULT 'android',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "RiderDeviceToken_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "RiderDeviceToken_token_key" ON "RiderDeviceToken"("token");
CREATE INDEX IF NOT EXISTS "RiderDeviceToken_riderId_idx" ON "RiderDeviceToken"("riderId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'RiderDeviceToken_riderId_fkey'
  ) THEN
    ALTER TABLE "RiderDeviceToken"
      ADD CONSTRAINT "RiderDeviceToken_riderId_fkey"
      FOREIGN KEY ("riderId") REFERENCES "Rider"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
