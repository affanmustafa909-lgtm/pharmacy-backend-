import assert from 'node:assert/strict'
import { deleteTestParcelHistory } from '../testSupport/parcelCleanup.js'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'

process.env.DELIVERY_OTP_REQUIRED = '0'
process.env.DELIVERY_PROOF_REQUIRED = '0'
process.env.DELIVERY_SIGNATURE_REQUIRED = '0'
process.env.DELIVERY_GPS_REQUIRED = '0'

const app = createApp()
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

let server: http.Server
let baseUrl = ''

let storeId = ''
let riderUser: { id: string; email: string; name: string }
let riderId = ''
let customerUser: { id: string; email: string; name: string }
let otherCustomer: { id: string; email: string; name: string }
let adminUser: { id: string; email: string; name: string }
let orderNumber = ''

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []
const createdAddressIds: string[] = []
/** Seeded primaries demoted so this suite can own isPrimary — must be restored in after(). */
let demotedPrimaryIds: string[] = []

function tokenFor(
  user: { id: string; email: string; name: string },
  role: 'CUSTOMER' | 'RIDER' | 'ADMIN',
  storeIdValue: string | null = null,
) {
  return signToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role,
    storeId: storeIdValue,
  })
}

async function api(
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown; token?: string } = {},
) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...options.headers,
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  const text = await response.text()
  let payload: unknown = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = text
  }
  return { status: response.status, body: payload as Record<string, unknown> | null }
}

before(async () => {
  const store = await prisma.store.findFirst({
    where: { status: 'active' },
    orderBy: { createdAt: 'asc' },
  })
  assert.ok(store, 'Need at least one active store in the local DB')
  storeId = store.id

  const passwordHash = await hashPassword('TestRider!234')

  riderUser = await prisma.user.create({
    data: {
      email: `rider.it.${suffix}@example.com`,
      name: 'IT Rider',
      role: 'RIDER',
      phone: '+15550001111',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(riderUser.id)

  // Clear primary so this test rider can be primary for assignment semantics.
  const previousPrimaries = await prisma.rider.findMany({
    where: { storeId, isPrimary: true },
    select: { id: true },
  })
  demotedPrimaryIds = previousPrimaries.map((item) => item.id)
  if (demotedPrimaryIds.length) {
    await prisma.rider.updateMany({
      where: { id: { in: demotedPrimaryIds } },
      data: { isPrimary: false },
    })
  }

  const rider = await prisma.rider.create({
    data: {
      name: 'IT Rider',
      phone: '+15550001111',
      vehicle: 'Bike',
      userId: riderUser.id,
      storeId,
      active: true,
      isPrimary: true,
      approvalStatus: 'approved',
      notes: 'integration-test-rider',
    },
  })
  riderId = rider.id
  createdRiderIds.push(rider.id)

  customerUser = await prisma.user.create({
    data: {
      email: `cust.it.${suffix}@example.com`,
      name: 'IT Customer',
      role: 'CUSTOMER',
      phone: '+15550002222',
      passwordHash: await hashPassword('TestCust!234'),
      emailVerifiedAt: new Date(),
    },
  })
  createdUserIds.push(customerUser.id)

  otherCustomer = await prisma.user.create({
    data: {
      email: `cust2.it.${suffix}@example.com`,
      name: 'IT Customer 2',
      role: 'CUSTOMER',
      phone: '+15550003333',
      passwordHash: await hashPassword('TestCust!234'),
      emailVerifiedAt: new Date(),
    },
  })
  createdUserIds.push(otherCustomer.id)

  adminUser = await prisma.user.create({
    data: {
      email: `admin.it.${suffix}@example.com`,
      name: 'IT Admin',
      role: 'ADMIN',
      passwordHash: await hashPassword('TestAdmin!234'),
    },
  })
  createdUserIds.push(adminUser.id)

  orderNumber = `IT-RDR-${suffix}`
  const order = await prisma.order.create({
    data: {
      number: orderNumber,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'placed',
      deliveryType: 'express',
      paymentLabel: 'COD',
      paymentStatus: 'unpaid',
      codExpectedAmount: 25,
      addressLine: '100 Test Ave, New York, NY',
      productSubtotal: 20,
      deliveryCharge: 5,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 25,
      items: {
        create: [
          {
            name: 'IT Calcium',
            sku: `IT-SKU-${suffix}`,
            unitPrice: 20,
            quantity: 1,
            lineTotal: 20,
          },
        ],
      },
    },
  })
  createdOrderIds.push(order.id)

  server = http.createServer(app)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addressInfo = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addressInfo.port}`
})

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  }).catch(() => undefined)

  if (createdOrderIds.length) {
    await prisma.orderActivity.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderCharge.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderMessage.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await deleteTestParcelHistory(createdOrderIds)
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
  }
  if (createdAddressIds.length) {
    await prisma.customerAddress.deleteMany({ where: { id: { in: createdAddressIds } } })
  }
  if (createdRiderIds.length) {
    await prisma.riderNotification.deleteMany({ where: { riderId: { in: createdRiderIds } } })
    await prisma.rider.deleteMany({ where: { id: { in: createdRiderIds } } })
  }
  if (demotedPrimaryIds.length) {
    await prisma.rider.updateMany({
      where: { id: { in: demotedPrimaryIds } },
      data: { isPrimary: true },
    })
  }
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
})

test('Rider login returns RIDER role; customer cannot call /rider/me', async () => {
  const login = await api('POST', '/auth/login', {
    body: { email: riderUser.email, password: 'TestRider!234' },
  })
  assert.equal(login.status, 200)
  assert.equal((login.body?.user as { role?: string })?.role, 'RIDER')
  assert.ok(typeof login.body?.token === 'string')

  const customerToken = tokenFor(customerUser, 'CUSTOMER')
  const forbidden = await api('GET', '/rider/me', { token: customerToken })
  assert.equal(forbidden.status, 403)
})

test('Assigned orders lists the delivery order for the rider', async () => {
  const token = tokenFor(riderUser, 'RIDER', storeId)
  const res = await api('GET', '/rider/orders', { token })
  assert.equal(res.status, 200)
  const orders = (res.body?.orders as Array<{ id: string }>) || []
  assert.ok(orders.some((item) => item.id === orderNumber))
})

test('Confirm → Pickup → Deliver advances status; skip is rejected', async () => {
  const token = tokenFor(riderUser, 'RIDER', storeId)

  const skip = await api('POST', `/rider/orders/${orderNumber}/deliver`, { token, body: {} })
  assert.equal(skip.status, 400)

  const confirm = await api('POST', `/rider/orders/${orderNumber}/confirm`, { token, body: {} })
  assert.equal(confirm.status, 200)
  assert.equal(confirm.body?.status, 'preparing')

  const blockedPickup = await api('POST', `/rider/orders/${orderNumber}/pickup`, { token, body: {} })
  assert.equal(blockedPickup.status, 409)

  const verify = await api('POST', `/rider/orders/${orderNumber}/verify-pickup`, {
    token,
    body: { code: orderNumber, itemQuantities: [{ sku: `IT-SKU-${suffix}`, actualQuantity: 1 }], condition: 'intact' },
  })
  assert.equal(verify.status, 200)
  assert.equal(verify.body?.ok, true)

  const pickup = await api('POST', `/rider/orders/${orderNumber}/pickup`, { token, body: {} })
  assert.equal(pickup.status, 200)
  assert.equal(pickup.body?.status, 'out_for_delivery')

  const deliver = await api('POST', `/rider/orders/${orderNumber}/deliver`, { token, body: { collectedAmount: 25 } })
  assert.equal(deliver.status, 200, JSON.stringify(deliver.body))
  assert.equal(deliver.body?.status, 'delivered')
})

test('Rider GPS POST stores coords; customer tracking GET returns them', async () => {
  // Fresh order for GPS path (previous test delivered the first one).
  const gpsNumber = `IT-GPS-${suffix}`
  const gpsOrder = await prisma.order.create({
    data: {
      number: gpsNumber,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'out_for_delivery',
      deliveryType: 'express',
      paymentLabel: 'COD',
      addressLine: '100 Test Ave, New York, NY',
      productSubtotal: 12,
      deliveryCharge: 3,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 15,
      items: {
        create: [
          {
            name: 'IT GPS Med',
            sku: `IT-GPS-SKU-${suffix}`,
            unitPrice: 12,
            quantity: 1,
            lineTotal: 12,
          },
        ],
      },
    },
  })
  createdOrderIds.push(gpsOrder.id)

  const riderToken = tokenFor(riderUser, 'RIDER', storeId)
  const ping = await api('POST', '/rider/location', {
    token: riderToken,
    body: { latitude: 40.7612, longitude: -73.9772 },
  })
  assert.equal(ping.status, 200)
  assert.equal(ping.body?.ok, true)

  const customerToken = tokenFor(customerUser, 'CUSTOMER')
  const tracking = await api('GET', `/orders/${gpsNumber}/tracking`, { token: customerToken })
  assert.equal(tracking.status, 200)
  const rider = tracking.body?.rider as {
    latitude?: number
    longitude?: number
    stale?: boolean
  } | null
  assert.ok(rider)
  assert.equal(rider.latitude, 40.7612)
  assert.equal(rider.longitude, -73.9772)
  assert.equal(rider.stale, false)

  const otherToken = tokenFor(otherCustomer, 'CUSTOMER')
  const denied = await api('GET', `/orders/${gpsNumber}/tracking`, { token: otherToken })
  assert.equal(denied.status, 404)
})

test('Unauthorized rider cannot update another rider order; concurrent status conflicts', async () => {
  const passwordHash = await hashPassword('OtherRider!234')
  const otherUser = await prisma.user.create({
    data: {
      email: `rider2.it.${suffix}@example.com`,
      name: 'Other Rider',
      role: 'RIDER',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(otherUser.id)
  const otherRider = await prisma.rider.create({
    data: {
      name: 'Other Rider',
      phone: '+15550004444',
      vehicle: 'Bike',
      userId: otherUser.id,
      storeId,
      active: true,
      isPrimary: false,
      approvalStatus: 'approved',
      notes: 'integration-test-other-rider',
    },
  })
  createdRiderIds.push(otherRider.id)

  const raceNumber = `IT-RACE-${suffix}`
  const raceOrder = await prisma.order.create({
    data: {
      number: raceNumber,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'placed',
      deliveryType: 'standard',
      paymentLabel: 'COD',
      addressLine: '100 Test Ave',
      productSubtotal: 10,
      deliveryCharge: 2,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 12,
      items: {
        create: [
          {
            name: 'IT Race Med',
            sku: `IT-RACE-SKU-${suffix}`,
            unitPrice: 10,
            quantity: 1,
            lineTotal: 10,
          },
        ],
      },
    },
  })
  createdOrderIds.push(raceOrder.id)

  const otherToken = tokenFor(otherUser, 'RIDER', storeId)
  const stolen = await api('POST', `/rider/orders/${raceNumber}/confirm`, {
    token: otherToken,
    body: {},
  })
  assert.equal(stolen.status, 404)

  const riderToken = tokenFor(riderUser, 'RIDER', storeId)

  const first = await api('POST', `/rider/orders/${raceNumber}/confirm`, {
    token: riderToken,
    body: {},
  })
  assert.equal(first.status, 200)

  // Stale optimistic lock: pretends status is still `placed`.
  const stale = await prisma.order.updateMany({
    where: { id: raceOrder.id, status: 'placed', riderId },
    data: { status: 'preparing' },
  })
  assert.equal(stale.count, 0)

  // Invalid skip from preparing → delivered
  const skip = await api('POST', `/rider/orders/${raceNumber}/deliver`, {
    token: riderToken,
    body: {},
  })
  assert.equal(skip.status, 400)
})
