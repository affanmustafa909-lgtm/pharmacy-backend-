import { prisma } from "./src/lib/prisma.js";

try {
  const stores = await prisma.store.findMany({
    select: {
      id: true,
      name: true,
      address: true,
      country: true,
      mapLat: true,
      mapLng: true,
      status: true,
      isOpen: true,
      acceptingOrders: true,
      maxDeliveryDistanceKm: true,
      deliveryOptions: {
        select: {
          type: true,
          available: true,
          deliveryArea: true,
          etaMinutes: true,
        },
      },
    },
  });

  console.table(stores.map(s => ({
    name: s.name,
    address: s.address,
    country: s.country,
    latitude: s.mapLat,
    longitude: s.mapLng,
    status: s.status,
    isOpen: s.isOpen,
    acceptingOrders: s.acceptingOrders,
    maxKm: s.maxDeliveryDistanceKm,
    options: JSON.stringify(s.deliveryOptions),
  })));
} finally {
  await prisma.$disconnect();
}
