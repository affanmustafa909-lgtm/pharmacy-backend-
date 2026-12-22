-- Phase 4: offline sync idempotency + language/notification prefs (additive).

ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "preferredLanguage" TEXT NOT NULL DEFAULT 'en';
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "notificationPrefs" JSONB NOT NULL DEFAULT '{}';

ALTER TABLE "ScanHistory" ADD COLUMN IF NOT EXISTS "clientId" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "ScanHistory_customerId_clientId_key"
  ON "ScanHistory"("customerId", "clientId");

CREATE INDEX IF NOT EXISTS "ScanHistory_barcode_idx" ON "ScanHistory"("barcode");
