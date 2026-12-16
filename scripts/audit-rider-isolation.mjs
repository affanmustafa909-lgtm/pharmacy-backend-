import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

function orderFromData(data) {
  if (data && typeof data === 'object' && !Array.isArray(data) && typeof data.orderNumber === 'string') {
    return data.orderNumber
  }
  return null
}

const riders = await prisma.rider.findMany({
  where: { active: true, approvalStatus: 'approved' },
  select: {
    id: true,
    name: true,
    storeId: true,
    userId: true,
    phone: true,
    isPrimary: true,
  },
  orderBy: { name: 'asc' },
})

console.log(
  JSON.stringify(
    {
      riderCount: riders.length,
      riders: riders.map((r) => ({
        id: r.id,
        name: r.name,
        storeId: r.storeId,
        isPrimary: r.isPrimary,
        userId: r.userId,
      })),
    },
    null,
    2,
  ),
)

for (const r of riders) {
  const orders = await prisma.order.findMany({
    where: { riderId: r.id },
    select: { number: true, status: true },
    orderBy: { createdAt: 'desc' },
    take: 20,
  })
  const notes = await prisma.riderNotification.findMany({
    where: { riderId: r.id },
    orderBy: { createdAt: 'desc' },
    take: 30,
  })

  const mismatches = []
  for (const n of notes) {
    const orderNumber = orderFromData(n.data)
    if (!orderNumber) continue
    const order = await prisma.order.findFirst({
      where: { number: orderNumber },
      select: { number: true, riderId: true, status: true },
    })
    if (!order) {
      mismatches.push({ orderNumber, reason: 'order_missing', noteTitle: n.title })
      continue
    }
    if (order.riderId !== r.id) {
      mismatches.push({
        orderNumber,
        reason: 'order_not_currently_assigned',
        currentRiderId: order.riderId,
        noteTitle: n.title,
        noteType: n.type,
        action:
          n.data && typeof n.data === 'object' && !Array.isArray(n.data) ? n.data.action : null,
      })
    }
  }

  // Wrong riderId on notifications that share userId with another rider? (shouldn't happen)
  const notesByUser = r.userId
    ? await prisma.riderNotification.findMany({
        where: { userId: r.userId, NOT: { riderId: r.id } },
        take: 10,
        select: { id: true, riderId: true, title: true },
      })
    : []

  console.log(
    JSON.stringify(
      {
        rider: r.name,
        riderId: r.id,
        assignedOrders: orders,
        notificationCount: notes.length,
        sampleNotes: notes.slice(0, 8).map((n) => ({
          title: n.title,
          orderNumber: orderFromData(n.data),
          type: n.type,
        })),
        notificationsPointingAtOtherRidersOrders: mismatches,
        notificationsWithSameUserIdDifferentRiderId: notesByUser,
      },
      null,
      2,
    ),
  )
}

// Cross-check: any notification whose riderId does not match order.riderId for active order notifications
const recent = await prisma.riderNotification.findMany({
  where: { type: { in: ['order', 'message'] } },
  orderBy: { createdAt: 'desc' },
  take: 100,
})
const cross = []
for (const n of recent) {
  const orderNumber = orderFromData(n.data)
  if (!orderNumber) continue
  const order = await prisma.order.findFirst({
    where: { number: orderNumber },
    select: { riderId: true, status: true, number: true },
  })
  if (!order) continue
  if (order.riderId && order.riderId !== n.riderId) {
    cross.push({
      notificationId: n.id,
      notificationRiderId: n.riderId,
      orderNumber: order.number,
      orderRiderId: order.riderId,
      title: n.title,
      action: n.data && typeof n.data === 'object' && !Array.isArray(n.data) ? n.data.action : null,
    })
  }
}
console.log(JSON.stringify({ recentCrossAssignedNotifications: cross.slice(0, 40), crossCount: cross.length }, null, 2))

await prisma.$disconnect()
