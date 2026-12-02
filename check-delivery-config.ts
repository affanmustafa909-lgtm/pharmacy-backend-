import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const stores = await prisma.store.findMany({
    orderBy: { name: "asc" },
    select: {
      id: true,
      name: true,
      city: true,
      country: true,
      mapLat: true,
      mapLng: true,
      maxDeliveryDistanceKm: true,
      chargeRules: {
        where: { active: true },
        orderBy: [{ deliveryType: "asc" }, { minDistanceKm: "asc" }],
        select: {
          id: true,
          kind: true,
          label: true,
          mode: true,
          amount: true,
          deliveryType: true,
          minDistanceKm: true,
          maxDistanceKm: true,
          perKmRate: true,
        },
      },
      deliveryOptions: {
        select: {
          type: true,
          label: true,
          available: true,
          fee: true,
          etaMinutes: true,
        },
      },
    },
  });

  for (const store of stores) {
    console.log("\n===== STORE:", store.name, "|", store.city, "=====");
    console.log("Coordinates:", store.mapLat, store.mapLng);
    console.log("Maximum delivery distance:", store.maxDeliveryDistanceKm);

    console.log("\nACTIVE CHARGE RULES:");
    console.table(store.chargeRules.map((r) => ({
      id: r.id,
      kind: r.kind,
      type: r.deliveryType,
      label: r.label,
      mode: r.mode,
      amount: String(r.amount),
      minKm: r.minDistanceKm,
      maxKm: r.maxDistanceKm,
      perKmRate: r.perKmRate == null ? null : String(r.perKmRate),
    })));

    console.log("\nDELIVERY OPTIONS:");
    console.table(store.deliveryOptions.map((o) => ({
      type: o.type,
      label: o.label,
      available: o.available,
      fee: String(o.fee),
      etaMinutes: o.etaMinutes,
    })));
  }
}

main()
  .catch((error) => {
    console.error("READ FAILED:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
