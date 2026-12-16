import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const stores = await prisma.store.findMany({
    select: {
      id: true,
      name: true,
      city: true,
      mapLat: true,
      mapLng: true,
      maxDeliveryDistanceKm: true,
      chargeRules: {
        select: {
          kind: true,
          label: true,
          mode: true,
          amount: true,
          deliveryType: true,
          minDistanceKm: true,
          maxDistanceKm: true,
          perKmRate: true,
          active: true
        }
      }
    }
  });

  console.dir(stores, { depth: null });
}

main().finally(() => prisma.$disconnect());
