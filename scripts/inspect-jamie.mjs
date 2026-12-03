import { PrismaClient } from '@prisma/client'
const p = new PrismaClient()
try {
  const jamie = await p.rider.findFirst({
    where: { name: { contains: 'Jamie' } },
    include: { user: { select: { email: true } }, store: { select: { code: true, name: true, id: true } } },
  })
  console.log('jamie', JSON.stringify(jamie, null, 2))
  const aliRiders = await p.rider.findMany({
    where: { store: { code: 'ALI' } },
    select: {
      id: true,
      name: true,
      active: true,
      approvalStatus: true,
      storeId: true,
      user: { select: { email: true } },
    },
  })
  console.log('aliRiders', JSON.stringify(aliRiders, null, 2))
  const mj = await p.order.count({ where: { customer: { email: 'michael.johnson@email.com' } } })
  console.log('michaelOrders', mj)
  const products = await p.product.findMany({
    where: { active: true, stock: { gt: 0 }, store: { code: 'ALI' } },
    select: { id: true, name: true, sku: true, stock: true, price: true, storeId: true },
    take: 3,
  })
  console.log('aliProducts', JSON.stringify(products, null, 2))
} finally {
  await p.$disconnect()
}
