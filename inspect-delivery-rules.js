const { PrismaClient } = require("@prisma/client");

async function main() {
  const prisma = new PrismaClient();

  try {
    const stores = await prisma.store.findMany({
      select: {
        id: true,
        name: true,
        city: true,
        chargeRules: {
          where: { kind: "DELIVERY", active: true },
          select: {
            id: true,
            label: true,
            mode: true,
            amount: true,
            deliveryType: true,
            minDistanceKm: true,
            maxDistanceKm: true,
            active: true
          }
        }
      }
    });

    for (const store of stores) {
      console.log("\nSTORE:", store.name, "| CITY:", store.city);
      console.table(store.chargeRules.map(rule => ({
        id: rule.id,
        type: rule.deliveryType,
        label: rule.label,
        mode: rule.mode,
        amount: String(rule.amount),
        minKm: rule.minDistanceKm,
        maxKm: rule.maxDistanceKm
      })));
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch(console.error);
