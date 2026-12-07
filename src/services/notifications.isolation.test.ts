import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { prisma } from '../lib/prisma.js'
import {
  listScopedRiderNotifications,
  notifyRiderInbox,
  revokeActionableRiderOrderNotifications,
} from './notifications.js'

const suffix = `iso-${Date.now().toString(36)}`
let storeAId = ''
let storeBId = ''
let riderAId = ''
let riderBId = ''
let orderSharedNumber = ''
let createdOrderIds: string[] = []
let createdRiderIds: string[] = []
let createdUserIds: string[] = []

before(async () => {
  const stores = await prisma.store.findMany({
    where: { status: 'active' },
    orderBy: { createdAt: 'asc' },
    take: 2,
  })
  assert.ok(stores.length >= 2, 'Need two active stores for isolation fixture')
  storeAId = stores[0].id
  storeBId = stores[1].id

  const userA = await prisma.user.create({
    data: {
      email: `rider-a-${suffix}@test.local`,
      name: `Iso Rider A ${suffix}`,
      role: 'RIDER',
      passwordHash: 'x',
    },
  })
  const userB = await prisma.user.create({
    data: {
      email: `rider-b-${suffix}@test.local`,
      name: `Iso Rider B ${suffix}`,
      role: 'RIDER',
      passwordHash: 'x',
    },
  })
  createdUserIds.push(userA.id, userB.id)

  const riderA = await prisma.rider.create({
    data: {
      name: `Iso Rider A ${suffix}`,
      phone: '03000000001',
      storeId: storeAId,
      userId: userA.id,
      active: true,
      approvalStatus: 'approved',
    },
  })
  const riderB = await prisma.rider.create({
    data: {
      name: `Iso Rider B ${suffix}`,
      phone: '03000000002',
      storeId: storeBId,
      userId: userB.id,
      active: true,
      approvalStatus: 'approved',
    },
  })
  createdRiderIds.push(riderA.id, riderB.id)
  riderAId = riderA.id
  riderBId = riderB.id

  orderSharedNumber = `RX-ISO-${suffix}`
})

after(async () => {
  await prisma.riderNotification.deleteMany({ where: { riderId: { in: createdRiderIds } } }).catch(() => undefined)
  await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } }).catch(() => undefined)
  await prisma.rider.deleteMany({ where: { id: { in: createdRiderIds } } }).catch(() => undefined)
  await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => undefined)
})

test('scoped inbox hides other-rider and store-mismatched order notifications', async () => {
  const customer = await prisma.user.findFirst({ where: { role: 'CUSTOMER' } })
  assert.ok(customer)

  // Current order belongs to rider B on store B.
  const order = await prisma.order.create({
    data: {
      number: orderSharedNumber,
      customerId: customer.id,
      storeId: storeBId,
      riderId: riderBId,
      status: 'placed',
      paymentStatus: 'unpaid',
      channel: 'test',
      deliveryType: 'standard',
      paymentLabel: 'Cash on delivery',
      addressLine: 'Test',
      productSubtotal: 10,
      deliveryCharge: 2,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 12,
    },
  })
  createdOrderIds.push(order.id)

  // Ghost notification for rider A: same order number, wrong store (simulates number reuse).
  await notifyRiderInbox({
    riderId: riderAId,
    type: 'order',
    title: 'New delivery order',
    body: `${orderSharedNumber} ghost`,
    data: {
      orderNumber: orderSharedNumber,
      storeId: storeAId,
      action: 'confirm',
      status: 'placed',
    },
  })

  // Legitimate notification for rider B.
  await notifyRiderInbox({
    riderId: riderBId,
    type: 'order',
    title: 'New delivery order',
    body: `${orderSharedNumber} owned`,
    data: {
      orderNumber: orderSharedNumber,
      storeId: storeBId,
      action: 'confirm',
      status: 'placed',
    },
  })

  const inboxA = await listScopedRiderNotifications(riderAId, 50)
  assert.equal(
    inboxA.notifications.some((n) => n.data.orderNumber === orderSharedNumber),
    false,
    'Rider A must not see rider B order via recycled number',
  )

  const inboxB = await listScopedRiderNotifications(riderBId, 50)
  const owned = inboxB.notifications.find((n) => n.data.orderNumber === orderSharedNumber)
  assert.ok(owned)
  assert.equal(owned.orderAccessible, true)
})

test('revoke removes actionable rows but keeps reassigned_away', async () => {
  const number = `${orderSharedNumber}-REV`
  await notifyRiderInbox({
    riderId: riderAId,
    type: 'order',
    title: 'New delivery order',
    body: number,
    data: { orderNumber: number, storeId: storeAId, action: 'confirm' },
  })
  await notifyRiderInbox({
    riderId: riderAId,
    type: 'order',
    title: 'Order reassigned',
    body: `${number} away`,
    data: { orderNumber: number, storeId: storeAId, action: 'reassigned_away' },
  })

  const revoked = await revokeActionableRiderOrderNotifications(riderAId, number)
  assert.ok(revoked.deleted >= 1)

  const remaining = await prisma.riderNotification.findMany({
    where: { riderId: riderAId },
  })
  const forOrder = remaining.filter((row) => {
    const data = row.data as Record<string, unknown>
    return data.orderNumber === number
  })
  assert.equal(forOrder.length, 1)
  assert.equal((forOrder[0].data as Record<string, unknown>).action, 'reassigned_away')
})
