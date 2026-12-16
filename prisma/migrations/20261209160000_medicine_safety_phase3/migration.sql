-- Phase 3 Medicine Safety: structured allergies, medications, monographs, interactions.
-- Preserves User.allergies free-text; optional import into CustomerAllergy as legacy.

DO $$ BEGIN
  CREATE TYPE "AllergyMatchStatus" AS ENUM ('matched', 'manual', 'uncertain');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  CREATE TYPE "SafetyVerificationStatus" AS ENUM ('unverified', 'verified', 'rejected', 'incomplete');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  CREATE TYPE "InteractionSeverity" AS ENUM ('minor', 'moderate', 'major', 'contraindicated', 'unknown');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "CustomerAllergy" (
  "id" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "medicineId" TEXT,
  "genericName" TEXT NOT NULL DEFAULT '',
  "enteredName" TEXT NOT NULL,
  "reaction" TEXT NOT NULL DEFAULT '',
  "matchStatus" "AllergyMatchStatus" NOT NULL DEFAULT 'manual',
  "legacyImported" BOOLEAN NOT NULL DEFAULT false,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CustomerAllergy_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "CustomerAllergy_customerId_createdAt_idx" ON "CustomerAllergy"("customerId", "createdAt");
CREATE INDEX IF NOT EXISTS "CustomerAllergy_genericName_idx" ON "CustomerAllergy"("genericName");
CREATE INDEX IF NOT EXISTS "CustomerAllergy_medicineId_idx" ON "CustomerAllergy"("medicineId");
CREATE UNIQUE INDEX IF NOT EXISTS "CustomerAllergy_customerId_medicineId_enteredName_key"
  ON "CustomerAllergy"("customerId", "medicineId", "enteredName");

DO $$ BEGIN
  ALTER TABLE "CustomerAllergy" ADD CONSTRAINT "CustomerAllergy_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "CustomerAllergy" ADD CONSTRAINT "CustomerAllergy_medicineId_fkey"
    FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "CustomerMedication" (
  "id" TEXT NOT NULL,
  "customerId" TEXT NOT NULL,
  "medicineId" TEXT,
  "productId" TEXT,
  "enteredName" TEXT NOT NULL,
  "genericName" TEXT NOT NULL DEFAULT '',
  "matchStatus" "AllergyMatchStatus" NOT NULL DEFAULT 'manual',
  "active" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CustomerMedication_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "CustomerMedication_customerId_active_idx" ON "CustomerMedication"("customerId", "active");
CREATE INDEX IF NOT EXISTS "CustomerMedication_medicineId_idx" ON "CustomerMedication"("medicineId");
CREATE UNIQUE INDEX IF NOT EXISTS "CustomerMedication_customerId_medicineId_enteredName_key"
  ON "CustomerMedication"("customerId", "medicineId", "enteredName");

DO $$ BEGIN
  ALTER TABLE "CustomerMedication" ADD CONSTRAINT "CustomerMedication_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "CustomerMedication" ADD CONSTRAINT "CustomerMedication_medicineId_fkey"
    FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "MedicineMonograph" (
  "id" TEXT NOT NULL,
  "medicineId" TEXT NOT NULL,
  "genericName" TEXT NOT NULL DEFAULT '',
  "brandNames" TEXT NOT NULL DEFAULT '',
  "activeIngredients" TEXT NOT NULL DEFAULT '',
  "strengthForm" TEXT NOT NULL DEFAULT '',
  "indications" TEXT NOT NULL DEFAULT '',
  "commonSideEffects" TEXT NOT NULL DEFAULT '',
  "seriousWarnings" TEXT NOT NULL DEFAULT '',
  "precautions" TEXT NOT NULL DEFAULT '',
  "storage" TEXT NOT NULL DEFAULT '',
  "rxRequiredNote" TEXT NOT NULL DEFAULT '',
  "contraindications" TEXT NOT NULL DEFAULT '',
  "sourceName" TEXT NOT NULL DEFAULT '',
  "sourceReference" TEXT NOT NULL DEFAULT '',
  "verificationStatus" "SafetyVerificationStatus" NOT NULL DEFAULT 'unverified',
  "lastVerifiedAt" TIMESTAMP(3),
  "reviewerId" TEXT,
  "reviewNotes" TEXT NOT NULL DEFAULT '',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MedicineMonograph_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "MedicineMonograph_medicineId_key" ON "MedicineMonograph"("medicineId");
CREATE INDEX IF NOT EXISTS "MedicineMonograph_verificationStatus_idx" ON "MedicineMonograph"("verificationStatus");

DO $$ BEGIN
  ALTER TABLE "MedicineMonograph" ADD CONSTRAINT "MedicineMonograph_medicineId_fkey"
    FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "MedicineMonograph" ADD CONSTRAINT "MedicineMonograph_reviewerId_fkey"
    FOREIGN KEY ("reviewerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "DrugInteraction" (
  "id" TEXT NOT NULL,
  "ingredientA" TEXT NOT NULL,
  "ingredientB" TEXT NOT NULL,
  "medicineAId" TEXT,
  "medicineBId" TEXT,
  "severity" "InteractionSeverity" NOT NULL DEFAULT 'unknown',
  "summary" TEXT NOT NULL,
  "concern" TEXT NOT NULL DEFAULT '',
  "nextStep" TEXT NOT NULL DEFAULT 'Talk to a pharmacist before combining these medicines.',
  "sourceName" TEXT NOT NULL DEFAULT '',
  "sourceReference" TEXT NOT NULL DEFAULT '',
  "verificationStatus" "SafetyVerificationStatus" NOT NULL DEFAULT 'unverified',
  "lastVerifiedAt" TIMESTAMP(3),
  "reviewerId" TEXT,
  "reviewNotes" TEXT NOT NULL DEFAULT '',
  "pairKey" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "DrugInteraction_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "DrugInteraction_pairKey_key" ON "DrugInteraction"("pairKey");
CREATE INDEX IF NOT EXISTS "DrugInteraction_ingredientA_idx" ON "DrugInteraction"("ingredientA");
CREATE INDEX IF NOT EXISTS "DrugInteraction_ingredientB_idx" ON "DrugInteraction"("ingredientB");
CREATE INDEX IF NOT EXISTS "DrugInteraction_verificationStatus_severity_idx" ON "DrugInteraction"("verificationStatus", "severity");

DO $$ BEGIN
  ALTER TABLE "DrugInteraction" ADD CONSTRAINT "DrugInteraction_medicineAId_fkey"
    FOREIGN KEY ("medicineAId") REFERENCES "Medicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "DrugInteraction" ADD CONSTRAINT "DrugInteraction_medicineBId_fkey"
    FOREIGN KEY ("medicineBId") REFERENCES "Medicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
DO $$ BEGIN
  ALTER TABLE "DrugInteraction" ADD CONSTRAINT "DrugInteraction_reviewerId_fkey"
    FOREIGN KEY ("reviewerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- Compatibility: import legacy free-text allergies as manual rows (non-destructive).
INSERT INTO "CustomerAllergy" ("id", "customerId", "enteredName", "genericName", "matchStatus", "legacyImported", "createdAt", "updatedAt")
SELECT
  gen_random_uuid()::text,
  u."id",
  trim(part),
  '',
  'manual',
  true,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "User" u
CROSS JOIN LATERAL unnest(string_to_array(u."allergies", ',')) AS part
WHERE u."role" = 'CUSTOMER'
  AND u."allergies" IS NOT NULL
  AND length(trim(u."allergies")) > 0
  AND length(trim(part)) > 0
  AND NOT EXISTS (
    SELECT 1 FROM "CustomerAllergy" ca
    WHERE ca."customerId" = u."id"
      AND ca."enteredName" = trim(part)
      AND ca."legacyImported" = true
  );
