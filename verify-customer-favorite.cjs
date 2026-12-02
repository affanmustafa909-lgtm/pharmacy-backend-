const { PrismaClient } = require("@prisma/client");

async function main() {
  const prisma = new PrismaClient();

  try {
    const result = await prisma.$queryRaw`
      SELECT
        to_regclass('"public"."CustomerFavorite"')::text AS table_name
    `;

    console.log("\n===== TABLE VERIFICATION =====");
    console.log(result);

    const indexes = await prisma.$queryRaw`
      SELECT indexname
      FROM pg_indexes
      WHERE schemaname = 'public'
        AND tablename = 'CustomerFavorite'
      ORDER BY indexname
    `;

    console.log("\n===== INDEX VERIFICATION =====");
    console.log(indexes);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
