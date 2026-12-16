-- Additive optional retail barcode / QR payload on Product.
ALTER TABLE "Product" ADD COLUMN IF NOT EXISTS "barcode" TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS "Product_storeId_barcode_key" ON "Product"("storeId", "barcode");
CREATE INDEX IF NOT EXISTS "Product_barcode_idx" ON "Product"("barcode");