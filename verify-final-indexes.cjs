const { PrismaClient } = require("@prisma/client");

async function main() {
  const prisma = new PrismaClient();

  try {
    const indexes = await prisma.$queryRaw`
      SELECT indexname, indexdef
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'Supplier'
      ORDER BY indexname
    `;
    console.table(indexes);

    const backups = await prisma.$queryRaw`
      SELECT
        to_regclass('"public"."StockMovement_backup_20261201"')::text AS backup_one,
        to_regclass('"public"."StockMovement_backup_pre_unitcost_20261201"')::text AS backup_two
    `;
    console.log("\n===== BACKUP TABLES =====");
    console.table(backups);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
