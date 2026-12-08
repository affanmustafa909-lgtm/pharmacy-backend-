-- AlterTable (idempotent for DBs already updated via db push / prior SQL)
ALTER TABLE "Setting" ADD COLUMN IF NOT EXISTS "currency" TEXT NOT NULL DEFAULT 'PKR';

-- Normalize legacy symbol tokens into ISO codes.
UPDATE "Setting"
SET "currency" = 'USD'
WHERE UPPER(TRIM("currency")) IN ('USD', '$', 'DOLLAR', 'DOLLARS');

UPDATE "Setting"
SET "currency" = 'PKR'
WHERE
  "currency" IS NULL
  OR TRIM("currency") = ''
  OR UPPER(TRIM(REPLACE("currency", '.', ''))) IN ('PKR', 'RS', 'RUPEE', 'RUPEES');
