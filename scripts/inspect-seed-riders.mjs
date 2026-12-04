import { PrismaClient } from '@prisma/client'
const p = new PrismaClient()
try {
  const riders = await p.rider.findMany({
    where: { user: { email: { in: ['alex.rider@hera.care', 'sam.rider@hera.care', 'jamie.rider@hera.care', 'rio.rider@hera.care'] } } },
    select: {
      id: true,
      name: true,
      active: true,
      approvalStatus: true,
      store: { select: { code: true, name: true, id: true } },
      user: { select: { email: true } },
    },
  })
  console.log(JSON.stringify(riders, null, 2))
  const orders = await p.order.findMany({
    where: { customer: { email: 'michael.johnson@email.com' } },
    select: {
      number: true,
      status: true,
      deliveryType: true,
      riderId: true,
      store: { select: { code: true, name: true, id: true } },
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' },
    take: 10,
  })
  console.log('michaelOrders', JSON.stringify(orders, null, 2))
  const products = await p.product.findMany({
    where: { published: true, onlineSale: true, store: { code: 'CTY' }, stock: { gt: 0 } },
    select: { id: true, name: true, stock: true, storeId: true },
    take: 3,
  })
  console.log('ctyProducts', JSON.stringify(products, null, 2))
} finally {
  await p.$disconnect()
}
