const { PrismaClient } = require("@prisma/client");

async function main() {
  const prisma = new PrismaClient();

  try {
    console.log("\n===== REMAINING TABLES =====");

    const tables = await prisma.$queryRaw`
      SELECT name AS table_name,
        CASE WHEN to_regclass('public."' || name || '"') IS NULL
          THEN 'MISSING'
          ELSE 'EXISTS'
        END AS status
      FROM unnest(ARRAY[
        'Supplier',
        'PurchaseInvoice',
        'PurchaseLine',
        'SupplierPayment',
        'StockTransfer'
      ]) AS name
      ORDER BY name
    `;
    console.table(tables);

    console.log("\n===== PURCHASE / TRANSFER ENUMS =====");

    const enums = await prisma.$queryRaw`
      SELECT t.typname AS enum_name, e.enumlabel AS enum_value
      FROM pg_type t
      JOIN pg_enum e ON e.enumtypid = t.oid
      JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = 'public'
        AND t.typname IN (
          'PurchaseStatus',
          'TransferStatus',
          'StockMovementReason'
        )
      ORDER BY t.typname, e.enumsortorder
    `;
    console.table(enums);

    console.log("\n===== EXISTING CUSTOMER FAVORITE ROW COUNT =====");

    const favorites = await prisma.$queryRaw`
      SELECT COUNT(*)::text AS total
      FROM "CustomerFavorite"
    `;
    console.table(favorites);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
