-- Additive Prescription fields used by photo-request / packaging uploads.
ALTER TABLE "Prescription" ADD COLUMN IF NOT EXISTS "uploadType" TEXT NOT NULL DEFAULT 'prescription';
ALTER TABLE "Prescription" ADD COLUMN IF NOT EXISTS "detectedDetails" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "Prescription" ADD COLUMN IF NOT EXISTS "linkedProductId" TEXT;
