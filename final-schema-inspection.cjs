const { PrismaClient } = require("@prisma/client");

async function main() {
  const prisma = new PrismaClient();

  try {
    console.log("\n===== INVENTORY BATCH DEFAULT =====");

    const batch = await prisma.$queryRaw`
      SELECT column_name, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'InventoryBatch'
        AND column_name = 'batchNumber'
    `;
    console.table(batch);

    console.log("\n===== PRESCRIPTION INDEXES =====");

    const indexes = await prisma.$queryRaw`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'Prescription'
      ORDER BY indexname
    `;
    console.table(indexes);

    console.log("\n===== BACKUP TABLE PRESERVATION =====");

    const backups = await prisma.$queryRaw`
      SELECT
        to_regclass('"public"."StockMovement_backup_20261201"')::text
          AS backup_one,
        to_regclass('"public"."StockMovement_backup_pre_unitcost_20261201"')::text
          AS backup_two
    `;
    console.table(backups);

    console.log("\n===== NEW TABLE COUNTS =====");

    const counts = await prisma.$queryRaw`
      SELECT
        (SELECT COUNT(*) FROM "Supplier")::text AS suppliers,
        (SELECT COUNT(*) FROM "PurchaseInvoice")::text AS invoices,
        (SELECT COUNT(*) FROM "PurchaseLine")::text AS purchase_lines,
        (SELECT COUNT(*) FROM "SupplierPayment")::text AS payments,
        (SELECT COUNT(*) FROM "StockTransfer")::text AS transfers
    `;
    console.table(counts);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
