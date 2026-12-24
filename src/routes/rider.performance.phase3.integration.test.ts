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
let riderA: { id: string; email: string; name: string }
let riderB: { id: string; email: string; name: string }
let riderAId = ''
let riderBId = ''
let adminUser: { id: string; email: string; name: string }
let customerUser: { id: string; email: string; name: string }
let productId = ''

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []
const createdProductIds: string[] = []

function tokenFor(user: { id: string; email: string; name: string }, role: 'CUSTOMER' | 'RIDER' | 'ADMIN' | 'STAFF', storeIdValue: string | null = null) {
  return signToken({ id: user.id, email: user.email, name: user.name, role, storeId: storeIdValue })
}

async function api(method: string, path: string, options: { token?: string; body?: unknown } = {}) {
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
  try { payload = text ? JSON.parse(text) : null } catch { payload = text }
  return { status: response.status, body: payload as Record<string, unknown> | null }
}

before(async () => {
  const stores = await prisma.store.findMany({ where: { status: 'active' }, take: 2, orderBy: { createdAt: 'asc' }, select: { id: true } })
  assert.ok(stores.length >= 2)
  storeId = stores[0].id

  const passwordHash = await hashPassword('Pass12345!')
  const mkUser = async (prefix: string, role: 'CUSTOMER' | 'RIDER' | 'ADMIN', store: string | null) => {
    const user = await prisma.user.create({ data: { email: `${prefix}-${suffix}@hera.local`, name: `QA ${prefix}`, passwordHash, role, storeId: store }, select: { id: true, email: true, name: true } })
    createdUserIds.push(user.id)
    return user
  }

  riderA = await mkUser('pa-rider-a', 'RIDER', storeId)
  riderB = await mkUser('pa-rider-b', 'RIDER', storeId)
  adminUser = await mkUser('pa-admin', 'ADMIN', null)
  customerUser = await mkUser('pa-customer', 'CUSTOMER', null)

  const ra = await prisma.rider.create({ data: { name: riderA.name, phone: '0300-1000001', storeId, userId: riderA.id, active: true, approvalStatus: 'approved' } })
  const rb = await prisma.rider.create({ data: { name: riderB.name, phone: '0300-1000002', storeId, userId: riderB.id, active: true, approvalStatus: 'approved' } })
  riderAId = ra.id
  riderBId = rb.id
  createdRiderIds.push(ra.id, rb.id)

  const product = await prisma.product.create({ data: { sku: `PA-${suffix}`, name: 'Phase 3 Product', storeId, stock: 20, price: 100, costPrice: 60 } })
  productId = product.id
  createdProductIds.push(product.id)

  server = await new Promise<http.Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  if (createdOrderIds.length) await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
  if (createdProductIds.length) {
    await prisma.stockMovement.deleteMany({ where: { productId: { in: createdProductIds } } })
    await prisma.product.deleteMany({ where: { id: { in: createdProductIds } } })
  }
  if (createdRiderIds.length) await prisma.rider.deleteMany({ where: { id: { in: createdRiderIds } } })
  if (createdUserIds.length) {
    await prisma.auditLog.deleteMany({ where: { actorId: { in: createdUserIds } } })
    await prisma.storeAssignment.deleteMany({ where: { userId: { in: createdUserIds } } })
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
})

async function createOrder(tag: string, riderId: string, status: 'delivered' | 'delivery_failed', pickup: Date | null, deliveredOrFailed: Date, fee = 50) {
  const order = await prisma.order.create({
    data: {
      number: `RX-PA-${tag}-${suffix}`.slice(0, 32),
      customerId: customerUser.id,
      storeId,
      riderId,
      status,
      paymentStatus: 'paid',
      deliveryType: 'standard',
      paymentLabel: 'Cash on delivery',
      addressLine: 'QA Analytics Address',
      productSubtotal: 100,
      deliveryCharge: fee,
      serviceCharge: 0,
      bfpCharge: 0,
      total: 150,
      pickupVerifiedAt: pickup,
      deliveredAt: status === 'delivered' ? deliveredOrFailed : null,
      deliveryFailedAt: status === 'delivery_failed' ? deliveredOrFailed : null,
      deliveryFailReason: status === 'delivery_failed' ? 'customer_unavailable' : '',
      items: { create: { productId, name: 'Phase 3 Product', sku: `PA-${suffix}`, quantity: 1, unitPrice: 100, lineTotal: 100 } },
    },
    select: { id: true, number: true },
  })
  createdOrderIds.push(order.id)
  return order
}

test('rider analytics count completed, failed, duration, earnings and isolate riders', async () => {
  const now = new Date()
  const oneHourAgo = new Date(now.getTime() - 60 * 60 * 1000)
  const oneHourLater = new Date(now.getTime() - 30 * 60 * 1000)

  await createOrder('DEL1', riderAId, 'delivered', oneHourAgo, oneHourLater, 50)
  await createOrder('DEL2', riderAId, 'delivered', null, now, 75)
  await createOrder('FAIL1', riderAId, 'delivery_failed', oneHourAgo, now, 50)
  await createOrder('OTHER', riderBId, 'delivered', oneHourAgo, oneHourLater, 500)

  const riderToken = tokenFor(riderA, 'RIDER', storeId)
  const riderRes = await api('GET', '/rider/analytics?range=lifetime', { token: riderToken })
  assert.equal(riderRes.status, 200)
  const analytics = riderRes.body?.analytics as Record<string, unknown>
  assert.equal(analytics.completedDeliveries, 2)
  assert.equal(analytics.failedDeliveries, 1)
  assert.equal(analytics.failedDeliveryRate, 33.3)
  assert.equal(analytics.averageDeliveryTimeMinutes, 30)

  const monthly = analytics.monthlyEarnings as Record<string, unknown>
  assert.equal(monthly.amount, 125)
  assert.equal(monthly.status, 'associated_delivery_fees_not_rider_payout')
  assert.equal(monthly.codCollectedExcluded, true)
  assert.equal(analytics.acceptanceStatus, 'not_available')
  assert.equal(analytics.customerRatingStatus, 'not_available')
})

test('admin rider analytics requires store authorization and rider isolation', async () => {
  const adminToken = tokenFor(adminUser, 'ADMIN', null)
  const adminRes = await api('GET', `/admin/riders/${riderAId}/analytics?range=lifetime`, { token: adminToken })
  assert.equal(adminRes.status, 200)
  const adminAnalytics = adminRes.body?.analytics as Record<string, unknown>
  assert.equal(adminAnalytics.completedDeliveries, 2)

  const customerToken = tokenFor(customerUser, 'CUSTOMER', null)
  const denied = await api('GET', `/admin/riders/${riderAId}/analytics?range=lifetime`, { token: customerToken })
  assert.equal(denied.status, 403)
})
