-- Add store delivery coverage configuration.
ALTER TABLE "Store"
ADD COLUMN IF NOT EXISTS "deliveryCities" JSONB NOT NULL DEFAULT '[]'::jsonb;