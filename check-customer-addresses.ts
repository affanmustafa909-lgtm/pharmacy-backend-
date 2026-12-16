import { prisma } from "./src/lib/prisma.js";

try {
  const addresses = await prisma.customerAddress.findMany({
    select: {
      id: true,
      customerId: true,
      line: true,
      subCity: true,
      city: true,
      state: true,
      country: true,
      latitude: true,
      longitude: true,
      isDefault: true,
    },
    take: 20,
  });

  console.table(addresses);
} finally {
  await prisma.$disconnect();
}
