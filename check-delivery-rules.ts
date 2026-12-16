import { prisma } from "./src/lib/prisma.js";

try {
  const stores = await prisma.store.findMany({
    select: {
      id: true,
      name: true,
      city: true,
      chargeRules: {
        where: { kind: "DELIVERY", active: true },
        select: {
          label: true,
          deliveryType: true,
          amount: true,
          minDistanceKm: true,
          maxDistanceKm: true,
          perKmRate: true,
        },
        orderBy: { deliveryType: "asc" },
      },
    },
    orderBy: { name: "asc" },
  });

  for (const store of stores) {
    console.log("\nSTORE:", store.name, "| CITY:", store.city);
    console.table(store.chargeRules.map(rule => ({
      label: rule.label,
      type: rule.deliveryType,
      amount: String(rule.amount),
      minKm: rule.minDistanceKm,
      maxKm: rule.maxDistanceKm,
      perKm: rule.perKmRate == null ? null : String(rule.perKmRate),
    })));
  }
} finally {
  await prisma.$disconnect();
}
