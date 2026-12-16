-- DropIndex
DROP INDEX "Supplier_storeId_name_key";

-- DropTable
DROP TABLE "StockMovement_backup_20261201";

-- DropTable
DROP TABLE "StockMovement_backup_pre_unitcost_20261201";

-- CreateIndex
CREATE INDEX "Supplier_storeId_name_idx" ON "Supplier"("storeId", "name");

