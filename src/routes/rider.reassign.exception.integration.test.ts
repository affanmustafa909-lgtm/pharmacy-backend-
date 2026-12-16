import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'

const app = createApp()
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

let server: http.Server
let baseUrl = ''
let storeId = ''
let riderAUser: { id: string; email: string; name: string }
let riderAId = ''
let riderBUser: { id: string; email: string; name: string }
let riderBId = ''
let customerUser: { id: string; email: string; name: string }
let adminUser: { id: string; email: string; name: string }
let orderNumber = ''
let orderId = ''

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []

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
  options: { body?: unknown; token?: string } = {},
) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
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
  return { status: response.status, body: payload as Record<string, any> }
}

before(async () => {
  const store = await prisma.store.findFirst({
    where: { status: 'active' },
    orderBy: { createdAt: 'asc' },
  })
  assert.ok(store, 'Need an active store')
  storeId = store.id

  const passwordHash = await hashPassword('ReassignExc!234')

  riderAUser = await prisma.user.create({
    data: {
      email: `rea.a.${suffix}@example.com`,
      name: 'Rider A',
      role: 'RIDER',
      phone: '+15552001111',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(riderAUser.id)
  const riderA = await prisma.rider.create({
    data: {
      name: 'Rider A',
      phone: '+15552001111',
      vehicle: 'Bike',
      userId: riderAUser.id,
      storeId,
      active: true,
      approvalStatus: 'approved',
    },
  })
  riderAId = riderA.id
  createdRiderIds.push(riderAId)

  riderBUser = await prisma.user.create({
    data: {
      email: `rea.b.${suffix}@example.com`,
      name: 'Rider B',
      role: 'RIDER',
      phone: '+15552002222',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(riderBUser.id)
  const riderB = await prisma.rider.create({
    data: {
      name: 'Rider B',
      phone: '+15552002222',
      vehicle: 'Bike',
      userId: riderBUser.id,
      storeId,
      active: true,
      approvalStatus: 'approved',
    },
  })
  riderBId = riderB.id
  createdRiderIds.push(riderBId)

  customerUser = await prisma.user.create({
    data: {
      email: `rea.cust.${suffix}@example.com`,
      name: 'Reassign Customer',
      role: 'CUSTOMER',
      passwordHash,
      phone: '+15552003333',
    },
  })
  createdUserIds.push(customerUser.id)

  adminUser = await prisma.user.create({
    data: {
      email: `rea.admin.${suffix}@example.com`,
      name: 'Reassign Admin',
      role: 'ADMIN',
      passwordHash,
    },
  })
  createdUserIds.push(adminUser.id)

  orderNumber = `IT-REA-${suffix}`
  const order = await prisma.order.create({
    data: {
      number: orderNumber,
      customerId: customerUser.id,
      storeId,
      riderId: riderAId,
      status: 'out_for_delivery',
      deliveryType: 'express',
      paymentLabel: 'Visa',
      paymentStatus: 'paid',
      addressLine: '500 Reassign Rd',
      productSubtotal: 20,
      deliveryCharge: 4,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 24,
      items: {
        create: [
          {
            name: 'Reassign Med',
            sku: `IT-REA-${suffix}`,
            unitPrice: 20,
            quantity: 1,
            lineTotal: 20,
          },
        ],
      },
    },
  })
  orderId = order.id
  createdOrderIds.push(orderId)

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addr.port}`
})

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  })
  if (createdOrderIds.length) {
    await prisma.orderActivity.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
  }
  if (createdRiderIds.length) {
    await prisma.riderNotification.deleteMany({ where: { riderId: { in: createdRiderIds } } })
    await prisma.rider.deleteMany({ where: { id: { in: createdRiderIds } } })
  }
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
})

test('Previous rider loses access after mid-lifecycle reassignment; new rider gains it', async () => {
  const adminToken = tokenFor(adminUser, 'ADMIN')
  const tokenA = tokenFor(riderAUser, 'RIDER', storeId)
  const tokenB = tokenFor(riderBUser, 'RIDER', storeId)

  const beforeA = await api('GET', `/rider/orders/${orderNumber}`, { token: tokenA })
  assert.equal(beforeA.status, 200)

  const reassign = await api('POST', `/admin/orders/${orderNumber}/assign-rider`, {
    token: adminToken,
    body: { riderId: riderBId },
  })
  assert.equal(reassign.status, 200)
  assert.equal(reassign.body?.riderId, riderBId)
  assert.equal(reassign.body?.status, 'out_for_delivery')
  assert.equal(reassign.body?.previousRiderId, riderAId)

  const db = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  assert.equal(db.riderId, riderBId)
  assert.equal(db.status, 'out_for_delivery')
  assert.equal(db.number, orderNumber)

  const afterA = await api('GET', `/rider/orders/${orderNumber}`, { token: tokenA })
  assert.equal(afterA.status, 404)

  const afterB = await api('GET', `/rider/orders/${orderNumber}`, { token: tokenB })
  assert.equal(afterB.status, 200)

  const history = await prisma.orderActivity.findMany({
    where: { orderId, label: 'Rider reassigned' },
  })
  assert.ok(history.length >= 1)

  const notifyB = await prisma.riderNotification.findFirst({
    where: { riderId: riderBId, title: 'Order reassigned to you' },
    orderBy: { createdAt: 'desc' },
  })
  assert.ok(notifyB)

  const notifyA = await prisma.riderNotification.findFirst({
    where: { riderId: riderAId, title: 'Order reassigned' },
    orderBy: { createdAt: 'desc' },
  })
  assert.ok(notifyA)
})

test('Only assigned rider can report exception; cooldown blocks duplicate; ack does not deliver', async () => {
  const adminToken = tokenFor(adminUser, 'ADMIN')
  const tokenA = tokenFor(riderAUser, 'RIDER', storeId)
  const tokenB = tokenFor(riderBUser, 'RIDER', storeId)

  const denied = await api('POST', `/rider/orders/${orderNumber}/exception`, {
    token: tokenA,
    body: { reason: 'customer_unavailable' },
  })
  assert.equal(denied.status, 404)

  const reported = await api('POST', `/rider/orders/${orderNumber}/exception`, {
    token: tokenB,
    body: { reason: 'incorrect_address', note: 'Building number missing' },
  })
  assert.equal(reported.status, 200)
  assert.equal(reported.body?.status, 'out_for_delivery')

  const dup = await api('POST', `/rider/orders/${orderNumber}/exception`, {
    token: tokenB,
    body: { reason: 'customer_not_answering' },
  })
  assert.equal(dup.status, 409)

  const list = await api('GET', '/admin/delivery-exceptions', { token: adminToken })
  assert.equal(list.status, 200)
  const rows = (list.body?.exceptions as Array<Record<string, unknown>>) || []
  const match = rows.find((row) => row.orderNumber === orderNumber)
  assert.ok(match)
  assert.equal(match.reportedRiderId, riderBId)
  assert.match(String(match.detail), /incorrect address/i)

  const exceptionId = String(match.id)
  const ack = await api('POST', `/admin/orders/${orderNumber}/acknowledge-exception`, {
    token: adminToken,
    body: { note: 'Calling customer to clarify address', exceptionId },
  })
  assert.equal(ack.status, 200)
  assert.equal(ack.body?.orderStatus, 'out_for_delivery')

  const stillOpen = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  assert.equal(stillOpen.status, 'out_for_delivery')
  assert.notEqual(stillOpen.status, 'delivered')
})

test('Concurrent reassignment: second request conflicts', async () => {
  const adminToken = tokenFor(adminUser, 'ADMIN')
  // Put order back on A for conflict probe.
  await prisma.order.update({
    where: { id: orderId },
    data: { riderId: riderAId, status: 'preparing' },
  })

  const first = await api('POST', `/admin/orders/${orderNumber}/assign-rider`, {
    token: adminToken,
    body: { riderId: riderBId },
  })
  assert.equal(first.status, 200)

  const second = await api('POST', `/admin/orders/${orderNumber}/assign-rider`, {
    token: adminToken,
    body: { riderId: riderBId },
  })
  assert.equal(second.status, 400)
})
