const { PrismaClient } = require("@prisma/client");

async function main() {
  const prisma = new PrismaClient();

  try {
    const stores = await prisma.store.findMany({
      orderBy: { name: "asc" },
      include: {
        chargeRules: {
          orderBy: [{ deliveryType: "asc" }, { minDistanceKm: "asc" }],
        },
        deliveryOptions: {
          orderBy: { type: "asc" },
        },
      },
    });

    for (const store of stores) {
      console.log("\n===== STORE:", store.name, "=====");
      console.log("ID:", store.id);
      console.log("City:", store.city);
      console.log("Max distance:", store.maxDeliveryDistanceKm);

      console.log("\nCHARGE RULES:");
      console.table(store.chargeRules.map((r) => ({
        id: r.id,
        kind: r.kind,
        type: r.deliveryType,
        label: r.label,
        mode: r.mode,
        amount: String(r.amount),
        minKm: r.minDistanceKm,
        maxKm: r.maxDistanceKm,
        active: r.active,
      })));

      console.log("\nDELIVERY OPTIONS:");
      console.table(store.deliveryOptions.map((o) => ({
        id: o.id,
        type: o.type,
        fee: String(o.fee),
        etaMinutes: o.etaMinutes,
        available: o.available,
      })));
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error("READ FAILED:", error);
  process.exitCode = 1;
});
