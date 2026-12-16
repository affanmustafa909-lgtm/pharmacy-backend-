import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
try {
  const admins = await prisma.user.findMany({
    where: { role: { in: ['ADMIN', 'STAFF'] } },
    select: { email: true, role: true, name: true },
    take: 10,
  })
  const riders = await prisma.rider.findMany({
    where: { approvalStatus: 'approved', active: true },
    select: {
      id: true,
      name: true,
      storeId: true,
      phone: true,
      user: { select: { email: true } },
    },
    take: 10,
  })
  const customers = await prisma.user.findMany({
    where: { role: 'CUSTOMER' },
    select: { id: true, email: true, name: true },
    take: 10,
  })
  const orders = await prisma.order.findMany({
    where: {
      deliveryType: { not: 'pickup' },
      status: { in: ['placed', 'preparing', 'out_for_delivery'] },
    },
    select: {
      id: true,
      number: true,
      status: true,
      storeId: true,
      riderId: true,
      customerId: true,
      deliveryType: true,
      customer: { select: { email: true, name: true } },
      store: { select: { name: true, code: true } },
      rider: { select: { name: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 15,
  })
  const reviewCount = await prisma.storeReview.count()
  console.log(
    JSON.stringify(
      {
        admins,
        riders,
        customers,
        activeDeliveryOrders: orders,
        storeReviewCount: reviewCount,
      },
      null,
      2,
    ),
  )
} finally {
  await prisma.$disconnect()
}
