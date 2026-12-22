BEGIN;

CREATE TYPE "CaregiverAccessStatus" AS ENUM (
  'requested',
  'approved',
  'rejected',
  'revoked'
);

CREATE TABLE "FamilyMember" (
  "id" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "displayName" TEXT NOT NULL,
  "relationship" TEXT NOT NULL DEFAULT 'other',
  "dateOfBirth" TIMESTAMP(3),
  "gender" TEXT NOT NULL DEFAULT '',
  "isSelf" BOOLEAN NOT NULL DEFAULT false,
  "isActive" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "FamilyMember_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "CaregiverAccess" (
  "id" TEXT NOT NULL,
  "ownerId" TEXT NOT NULL,
  "caregiverUserId" TEXT NOT NULL,
  "status" "CaregiverAccessStatus" NOT NULL DEFAULT 'requested',
  "viewHealth" BOOLEAN NOT NULL DEFAULT false,
  "manageMedications" BOOLEAN NOT NULL DEFAULT false,
  "manageReminders" BOOLEAN NOT NULL DEFAULT false,
  "viewPrescriptions" BOOLEAN NOT NULL DEFAULT false,
  "requestedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "approvedAt" TIMESTAMP(3),
  "revokedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CaregiverAccess_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "CheckoutGroup" ADD COLUMN "familyMemberId" TEXT;
ALTER TABLE "CustomerAllergy" ADD COLUMN "familyMemberId" TEXT;
ALTER TABLE "CustomerMedication" ADD COLUMN "familyMemberId" TEXT;
ALTER TABLE "Order" ADD COLUMN "familyMemberId" TEXT;
ALTER TABLE "Prescription" ADD COLUMN "familyMemberId" TEXT;
ALTER TABLE "Reminder" ADD COLUMN "familyMemberId" TEXT;

CREATE INDEX "FamilyMember_ownerId_isActive_idx"
  ON "FamilyMember"("ownerId", "isActive");

CREATE INDEX "FamilyMember_ownerId_isSelf_idx"
  ON "FamilyMember"("ownerId", "isSelf");

CREATE UNIQUE INDEX "FamilyMember_id_ownerId_key"
  ON "FamilyMember"("id", "ownerId");

CREATE UNIQUE INDEX "FamilyMember_one_self_per_owner_key"
  ON "FamilyMember"("ownerId") WHERE "isSelf" = true;

CREATE UNIQUE INDEX "CaregiverAccess_ownerId_caregiverUserId_key"
  ON "CaregiverAccess"("ownerId", "caregiverUserId");

CREATE INDEX "CaregiverAccess_caregiverUserId_status_idx"
  ON "CaregiverAccess"("caregiverUserId", "status");

CREATE INDEX "CaregiverAccess_ownerId_status_idx"
  ON "CaregiverAccess"("ownerId", "status");

DROP INDEX "CustomerAllergy_customerId_medicineId_enteredName_key";
DROP INDEX "CustomerMedication_customerId_medicineId_enteredName_key";

CREATE UNIQUE INDEX "CustomerAllergy_legacy_unique"
  ON "CustomerAllergy"("customerId", "medicineId", "enteredName")
  WHERE "familyMemberId" IS NULL;

CREATE UNIQUE INDEX "CustomerAllergy_family_unique"
  ON "CustomerAllergy"("customerId", "familyMemberId", "medicineId", "enteredName")
  WHERE "familyMemberId" IS NOT NULL;

CREATE UNIQUE INDEX "CustomerMedication_legacy_unique"
  ON "CustomerMedication"("customerId", "medicineId", "enteredName")
  WHERE "familyMemberId" IS NULL;

CREATE UNIQUE INDEX "CustomerMedication_family_unique"
  ON "CustomerMedication"("customerId", "familyMemberId", "medicineId", "enteredName")
  WHERE "familyMemberId" IS NOT NULL;

ALTER TABLE "FamilyMember"
  ADD CONSTRAINT "FamilyMember_ownerId_fkey"
  FOREIGN KEY ("ownerId") REFERENCES "User"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CaregiverAccess"
  ADD CONSTRAINT "CaregiverAccess_ownerId_fkey"
  FOREIGN KEY ("ownerId") REFERENCES "User"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CaregiverAccess"
  ADD CONSTRAINT "CaregiverAccess_caregiverUserId_fkey"
  FOREIGN KEY ("caregiverUserId") REFERENCES "User"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CheckoutGroup"
  ADD CONSTRAINT "CheckoutGroup_familyMemberId_customerId_fkey"
  FOREIGN KEY ("familyMemberId", "customerId")
  REFERENCES "FamilyMember"("id", "ownerId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CustomerAllergy"
  ADD CONSTRAINT "CustomerAllergy_familyMemberId_customerId_fkey"
  FOREIGN KEY ("familyMemberId", "customerId")
  REFERENCES "FamilyMember"("id", "ownerId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "CustomerMedication"
  ADD CONSTRAINT "CustomerMedication_familyMemberId_customerId_fkey"
  FOREIGN KEY ("familyMemberId", "customerId")
  REFERENCES "FamilyMember"("id", "ownerId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Order"
  ADD CONSTRAINT "Order_familyMemberId_customerId_fkey"
  FOREIGN KEY ("familyMemberId", "customerId")
  REFERENCES "FamilyMember"("id", "ownerId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Prescription"
  ADD CONSTRAINT "Prescription_familyMemberId_customerId_fkey"
  FOREIGN KEY ("familyMemberId", "customerId")
  REFERENCES "FamilyMember"("id", "ownerId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Reminder"
  ADD CONSTRAINT "Reminder_familyMemberId_customerId_fkey"
  FOREIGN KEY ("familyMemberId", "customerId")
  REFERENCES "FamilyMember"("id", "ownerId")
  ON DELETE RESTRICT ON UPDATE CASCADE;

INSERT INTO "FamilyMember" (
  "id", "ownerId", "displayName", "relationship",
  "isSelf", "isActive", "createdAt", "updatedAt"
)
SELECT
  'fam_' || replace(gen_random_uuid()::text, '-', ''),
  u."id",
  u."name",
  'self',
  true,
  true,
  CURRENT_TIMESTAMP,
  CURRENT_TIMESTAMP
FROM "User" u
WHERE u."role"::text = 'CUSTOMER';

UPDATE "CustomerMedication" m
SET "familyMemberId" = f."id"
FROM "FamilyMember" f
WHERE f."ownerId" = m."customerId" AND f."isSelf" = true;

UPDATE "Order" o
SET "familyMemberId" = f."id"
FROM "FamilyMember" f
WHERE f."ownerId" = o."customerId" AND f."isSelf" = true;

UPDATE "CheckoutGroup" c
SET "familyMemberId" = f."id"
FROM "FamilyMember" f
WHERE f."ownerId" = c."customerId" AND f."isSelf" = true;

COMMIT;