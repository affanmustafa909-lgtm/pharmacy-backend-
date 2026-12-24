import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { placeOrder } from '../services/orders.js'

process.env.DELIVERY_OTP_REQUIRED = '0'
process.env.DELIVERY_PROOF_REQUIRED = '0'
process.env.DELIVERY_SIGNATURE_REQUIRED = '0'
process.env.DELIVERY_GPS_REQUIRED = '0'

const app = createApp()
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

let server: http.Server
let baseUrl = ''
let storeId = ''
let productId = ''
let riderUser: { id: string; email: string; name: string }
let riderId = ''
let rider2User: { id: string; email: string; name: string }
let rider2Id = ''
let customerUser: { id: string; email: string; name: string }
let adminUser: { id: string; email: string; name: string }

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []
const createdAddressIds: string[] = []
const createdProductIds: string[] = []
let demotedPrimaryIds: string[] = []
let createdStoreId = ''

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
  return { status: response.status, body: payload as Record<string, unknown> | null }
}

before(async () => {
  const store = await prisma.store.create({
    data: { code: `RJ${suffix}`, name: 'Reject Test Pharmacy', address: 'Test address', openUntil: '23:59',
      city: 'Karachi', country: 'PK', mapLat: 24.8607, mapLng: 67.0011 },
  })
  storeId = store.id
  createdStoreId = store.id

  const product = await prisma.product.create({
    data: { storeId, sku: `RJ-${suffix}`, name: 'Reject Test Product', price: 18, stock: 20, published: true, held: false, onlineSale: true },
  })
  productId = product.id
  createdProductIds.push(product.id)

  const passwordHash = await hashPassword('RejectCod!234')

  riderUser = await prisma.user.create({
    data: {
      email: `reject.rider.${suffix}@example.com`,
      name: 'Reject Rider',
      role: 'RIDER',
      phone: '+15551001111',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(riderUser.id)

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
      name: 'Reject Rider',
      phone: '+15551001111',
      vehicle: 'Bike',
      userId: riderUser.id,
      storeId,
      active: true,
      isOnline: true,
      onBreak: false,
      isPrimary: true,
      approvalStatus: 'approved',
      notes: 'reject-cod-it',
    },
  })
  riderId = rider.id
  createdRiderIds.push(rider.id)

  rider2User = await prisma.user.create({
    data: {
      email: `reject.rider2.${suffix}@example.com`,
      name: 'Assign Rider',
      role: 'RIDER',
      phone: '+15551002222',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(rider2User.id)
  const rider2 = await prisma.rider.create({
    data: {
      name: 'Assign Rider',
      phone: '+15551002222',
      vehicle: 'Scooter',
      userId: rider2User.id,
      storeId,
      active: true,
      isOnline: true,
      onBreak: false,
      isPrimary: false,
      approvalStatus: 'approved',
      notes: 'reject-cod-it-2',
    },
  })
  rider2Id = rider2.id
  createdRiderIds.push(rider2.id)

  customerUser = await prisma.user.create({
    data: {
      email: `reject.cust.${suffix}@example.com`,
      name: 'Reject Customer',
      role: 'CUSTOMER',
      phone: '+15551003333',
      passwordHash: await hashPassword('RejectCust!234'),
    },
  })
  createdUserIds.push(customerUser.id)

  adminUser = await prisma.user.create({
    data: {
      email: `reject.admin.${suffix}@example.com`,
      name: 'Reject Admin',
      role: 'ADMIN',
      passwordHash: await hashPassword('RejectAdmin!234'),
    },
  })
  createdUserIds.push(adminUser.id)

  server = http.createServer(app)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  }).catch(() => undefined)

  if (createdOrderIds.length) {
    await prisma.customerNotification.deleteMany({
      where: { customerId: customerUser.id },
    }).catch(() => undefined)
    await prisma.orderActivity.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderCharge.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderMessage.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.storeReview.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => undefined)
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
  if (createdProductIds.length) {
    await prisma.product.deleteMany({ where: { id: { in: createdProductIds } } })
  }
  if (createdUserIds.length) {
    await prisma.customerNotification.deleteMany({ where: { customerId: { in: createdUserIds } } }).catch(() => undefined)
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
  if (createdStoreId) {
    await prisma.store.delete({ where: { id: createdStoreId } })
  }
})

test('Rider reject clears assignment, keeps placed, blocks preparing reject', async () => {
  const number = `IT-REJ-${suffix}`
  const order = await prisma.order.create({
    data: {
      number,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'placed',
      deliveryType: 'express',
      paymentLabel: 'Visa',
      paymentStatus: 'paid',
      addressLine: '200 Reject St',
      productSubtotal: 18,
      deliveryCharge: 4,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 22,
      items: {
        create: [{ name: 'Reject Med', sku: `IT-REJ-${suffix}`, unitPrice: 18, quantity: 1, lineTotal: 18 }],
      },
    },
  })
  createdOrderIds.push(order.id)

  const beforeNotices = await prisma.customerNotification.count({
    where: { customerId: customerUser.id },
  })

  const token = tokenFor(riderUser, 'RIDER', storeId)
  const badReason = await api('POST', `/rider/orders/${number}/reject`, {
    token,
    body: { reason: 'no' },
  })
  assert.equal(badReason.status, 400)

  const rejected = await api('POST', `/rider/orders/${number}/reject`, {
    token,
    body: { reason: 'Vehicle unavailable today' },
  })
  assert.equal(rejected.status, 200)
  assert.equal(rejected.body?.status, 'placed')
  assert.equal(rejected.body?.rider, null)

  const db = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
  assert.equal(db.riderId, null)
  assert.equal(db.status, 'placed')

  const activity = await prisma.orderActivity.findFirst({
    where: { orderId: order.id, label: 'Rider declined assignment' },
  })
  assert.ok(activity)
  assert.match(activity!.detail, /Vehicle unavailable/)

  const afterNotices = await prisma.customerNotification.count({
    where: { customerId: customerUser.id },
  })
  assert.equal(afterNotices, beforeNotices)

  const listGone = await api('GET', '/rider/orders', { token })
  assert.equal(listGone.status, 200)
  const ids = ((listGone.body?.orders as Array<{ id: string }>) || []).map((item) => item.id)
  assert.equal(ids.includes(number), false)

  const dup = await api('POST', `/rider/orders/${number}/reject`, {
    token,
    body: { reason: 'Trying again' },
  })
  assert.equal(dup.status, 404)

  // preparing cannot be rejected
  const prepNumber = `IT-REJ-PREP-${suffix}`
  const prep = await prisma.order.create({
    data: {
      number: prepNumber,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'preparing',
      deliveryType: 'express',
      paymentLabel: 'Visa',
      paymentStatus: 'paid',
      addressLine: '200 Reject St',
      productSubtotal: 10,
      deliveryCharge: 2,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 12,
      items: {
        create: [{ name: 'Prep Med', sku: `IT-REJ-PREP-${suffix}`, unitPrice: 10, quantity: 1, lineTotal: 10 }],
      },
    },
  })
  createdOrderIds.push(prep.id)
  const prepReject = await api('POST', `/rider/orders/${prepNumber}/reject`, {
    token,
    body: { reason: 'Too late to decline' },
  })
  assert.equal(prepReject.status, 400)
})

test('Admin assign-rider notifies new rider and restores assignment', async () => {
  const number = `IT-ASN-${suffix}`
  const order = await prisma.order.create({
    data: {
      number,
      customerId: customerUser.id,
      storeId,
      riderId: null,
      status: 'placed',
      deliveryType: 'standard',
      paymentLabel: 'Apple Pay',
      paymentStatus: 'paid',
      addressLine: '300 Assign Ave',
      productSubtotal: 15,
      deliveryCharge: 3,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 18,
      items: {
        create: [{ name: 'Assign Med', sku: `IT-ASN-${suffix}`, unitPrice: 15, quantity: 1, lineTotal: 15 }],
      },
      activities: {
        create: [{ label: 'Rider declined assignment', detail: 'prior', actor: 'Reject Rider' }],
      },
    },
  })
  createdOrderIds.push(order.id)

  const adminToken = tokenFor(adminUser, 'ADMIN')
  const assigned = await api('POST', `/admin/orders/${number}/assign-rider`, {
    token: adminToken,
    body: { riderId: rider2Id },
  })
  assert.equal(assigned.status, 200)
  assert.equal(assigned.body?.riderId, rider2Id)
  assert.equal(assigned.body?.status, 'placed')

  const db = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
  assert.equal(db.riderId, rider2Id)

  const note = await prisma.riderNotification.findFirst({
    where: { riderId: rider2Id, title: 'New delivery order' },
    orderBy: { createdAt: 'desc' },
  })
  assert.ok(note)

  const rider2Token = tokenFor(rider2User, 'RIDER', storeId)
  const list = await api('GET', '/rider/orders', { token: rider2Token })
  assert.equal(list.status, 200)
  const ids = ((list.body?.orders as Array<{ id: string }>) || []).map((item) => item.id)
  assert.ok(ids.includes(number))
})

test('COD placeOrder starts unpaid; deliver requires exact collection', async () => {
  const store = await prisma.store.findUniqueOrThrow({ where: { id: storeId } })
  const deliveryLat = store.mapLat ?? 24.8607
  const deliveryLng = store.mapLng ?? 67.0011
  const address = await prisma.customerAddress.create({
    data: {
      customerId: customerUser.id,
      label: 'COD Home',
      line: `400 COD Street, ${store.city || 'Karachi'}`,
      street: '400 COD Street',
      city: store.city || 'Karachi',
      state: '',
      country: store.country || 'PK',
      latitude: deliveryLat,
      longitude: deliveryLng,
      isDefault: true,
    },
  })
  createdAddressIds.push(address.id)

  const created = await placeOrder({
    customerId: customerUser.id,
    storeId,
    deliveryType: 'express',
    paymentLabel: 'Cash on delivery',
    addressId: address.id,
    addressLine: address.line,
    items: [{ productId, quantity: 1 }],
  })
  createdOrderIds.push(created.id)

  assert.equal(created.paymentStatus, 'unpaid')
  assert.equal(Number(created.codExpectedAmount), Number(created.total))
  assert.ok(created.riderId)

  if (created.riderId !== riderId) {
    await prisma.order.update({ where: { id: created.id }, data: { riderId } })
  }
  const ownerToken = tokenFor(riderUser, 'RIDER', storeId)

  await api('POST', `/rider/orders/${created.number}/confirm`, { token: ownerToken, body: {} })
  const verified = await api('POST', `/rider/orders/${created.number}/verify-pickup`, {
    token: ownerToken,
    body: { code: created.number, itemQuantities: [{ sku: `RJ-${suffix}`, actualQuantity: 1 }], condition: 'intact' },
  })
  assert.equal(verified.status, 200)
  await api('POST', `/rider/orders/${created.number}/pickup`, { token: ownerToken, body: {} })

  const missing = await api('POST', `/rider/orders/${created.number}/deliver`, {
    token: ownerToken,
    body: {},
  })
  assert.equal(missing.status, 400)

  const wrong = await api('POST', `/rider/orders/${created.number}/deliver`, {
    token: ownerToken,
    body: { collectedAmount: Number(created.total) - 1 },
  })
  assert.equal(wrong.status, 400)

  const ok = await api('POST', `/rider/orders/${created.number}/deliver`, {
    token: ownerToken,
    body: { collectedAmount: Number(created.total), note: 'Exact cash' },
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.body?.status, 'delivered')
  assert.equal(ok.body?.paymentStatus, 'paid')
  const cod = ok.body?.cod as { collectedAmount?: number; isCod?: boolean }
  assert.equal(cod?.isCod, true)
  assert.equal(cod?.collectedAmount, Number(created.total))

  const db = await prisma.order.findUniqueOrThrow({ where: { id: created.id } })
  assert.equal(db.paymentStatus, 'paid')
  assert.ok(db.codCollectedAt)
  assert.equal(Number(db.codCollectedAmount), Number(created.total))

  const again = await api('POST', `/rider/orders/${created.number}/deliver`, {
    token: ownerToken,
    body: { collectedAmount: Number(created.total) },
  })
  assert.ok(again.status === 400 || again.status === 409, JSON.stringify(again.body))
})

test('Online-paid deliver rejects COD body and leaves paymentStatus paid', async () => {
  const number = `IT-ONL-${suffix}`
  const txn = await prisma.paymentTransaction.create({
    data: {
      transactionId: `TXN-ONL-${suffix}`,
      customerId: customerUser.id,
      amount: 25,
      method: 'debit_card',
      status: 'succeeded',
      idempotencyKey: `IDEMP-ONL-${suffix}`,
      orderNumber: number,
      paidAt: new Date(),
    },
  })
  const order = await prisma.order.create({
    data: {
      number,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'out_for_delivery',
      pickupVerifiedAt: new Date(),
      pickupQuantityVerified: true,
      pickupPackageCondition: 'intact',
      deliveryType: 'express',
      paymentLabel: 'Visa',
      paymentStatus: 'paid',
      paymentTransactionId: txn.id,
      addressLine: '500 Online Blvd',
      productSubtotal: 20,
      deliveryCharge: 5,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 25,
      items: {
        create: [{ name: 'Online Med', sku: `IT-ONL-${suffix}`, unitPrice: 20, quantity: 1, lineTotal: 20 }],
      },
    },
  })
  createdOrderIds.push(order.id)

  const token = tokenFor(riderUser, 'RIDER', storeId)
  const blocked = await api('POST', `/rider/orders/${number}/deliver`, {
    token,
    body: { collectedAmount: 25 },
  })
  assert.equal(blocked.status, 400)

  const ok = await api('POST', `/rider/orders/${number}/deliver`, { token, body: {} })
  assert.equal(ok.status, 200)
  assert.equal(ok.body?.status, 'delivered')
  assert.equal(ok.body?.paymentStatus, 'paid')

  const db = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
  assert.equal(db.paymentStatus, 'paid')
  assert.equal(db.codCollectedAt, null)
  assert.equal(db.codCollectedAmount, null)
})
