-- AlterTable
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "reorderRemindersEnabled" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable
ALTER TABLE "Reminder" ADD COLUMN IF NOT EXISTS "kind" TEXT NOT NULL DEFAULT 'dose';
ALTER TABLE "Reminder" ADD COLUMN IF NOT EXISTS "intervalDays" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "Reminder" ADD COLUMN IF NOT EXISTS "nextFireAt" TIMESTAMP(3);
ALTER TABLE "Reminder" ADD COLUMN IF NOT EXISTS "lastNotifiedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "Reminder_enabled_nextFireAt_idx" ON "Reminder"("enabled", "nextFireAt");
CREATE INDEX IF NOT EXISTS "Reminder_customerId_productId_orderNumber_idx" ON "Reminder"("customerId", "productId", "orderNumber");
