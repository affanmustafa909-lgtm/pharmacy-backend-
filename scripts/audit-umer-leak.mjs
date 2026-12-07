import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

const umer = await prisma.rider.findUnique({
  where: { id: 'cmx63iy670033k524tlsoguva' },
  include: { store: true, user: { select: { id: true, email: true, name: true } } },
})
console.log('umer', JSON.stringify(umer, null, 2))

const notes = await prisma.riderNotification.findMany({
  where: { riderId: umer.id },
  orderBy: { createdAt: 'desc' },
})
console.log('umer notes', JSON.stringify(notes, null, 2))

for (const number of ['RX-10496', 'RX-10497', 'RX-10495']) {
  const order = await prisma.order.findFirst({
    where: { number },
    select: {
      id: true,
      number: true,
      riderId: true,
      storeId: true,
      status: true,
      createdAt: true,
      activities: { orderBy: { createdAt: 'asc' }, select: { label: true, detail: true, actor: true, createdAt: true } },
    },
  })
  console.log('ORDER', number, JSON.stringify(order, null, 2))
}

// All notifications for RX-10496 across riders
const all = await prisma.riderNotification.findMany({
  where: {
    OR: [
      { body: { contains: 'RX-10496' } },
      { body: { contains: 'RX-10497' } },
    ],
  },
  orderBy: { createdAt: 'asc' },
})
for (const n of all) {
  const rider = await prisma.rider.findUnique({
    where: { id: n.riderId },
    select: { name: true, storeId: true },
  })
  console.log({
    id: n.id,
    at: n.createdAt,
    riderId: n.riderId,
    riderName: rider?.name,
    storeId: rider?.storeId,
    title: n.title,
    body: n.body,
    data: n.data,
  })
}

// Check if Notice (admin) table somehow related - skip
// Who is primary for umer's store vs city pharmacy
const stores = await prisma.store.findMany({ select: { id: true, name: true } })
console.log('stores', stores)

await prisma.$disconnect()
