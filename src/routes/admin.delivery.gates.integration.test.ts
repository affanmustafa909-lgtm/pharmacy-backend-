import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { hashDeliveryOtp } from '../services/deliveryOtp.js'
import { saveDeliveryProof } from '../services/deliveryProof.js'

process.env.DELIVERY_OTP_REQUIRED = '1'
process.env.DELIVERY_PROOF_REQUIRED = '1'

const app = createApp()
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

let server: http.Server
let baseUrl = ''
let storeId = ''
let adminUser: { id: string; email: string; name: string }
let customerId = ''
let riderId = ''
let orderNumber = ''
let orderId = ''

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []

function adminToken() {
  return signToken({
    id: adminUser.id,
    email: adminUser.email,
    name: adminUser.name,
    role: 'ADMIN',
    storeId: null,
  })
}

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${adminToken()}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let payload: Record<string, unknown> | null = null
  try {
    payload = text ? (JSON.parse(text) as Record<string, unknown>) : null
  } catch {
    payload = { raw: text }
  }
  return { status: response.status, body: payload }
}

before(async () => {
  const store = await prisma.store.findFirst({ where: { status: 'active' }, orderBy: { createdAt: 'asc' } })
  assert.ok(store)
  storeId = store.id

  const passwordHash = await hashPassword('AdminGates!234')
  adminUser = await prisma.user.create({
    data: {
      email: `admin.gates.${suffix}@example.com`,
      name: 'Gates Admin',
      role: 'ADMIN',
      passwordHash,
    },
  })
  createdUserIds.push(adminUser.id)

  const customer = await prisma.user.create({
    data: {
      email: `cust.gates.${suffix}@example.com`,
      name: 'Gates Customer',
      role: 'CUSTOMER',
      passwordHash,
    },
  })
  customerId = customer.id
  createdUserIds.push(customer.id)

  const riderUser = await prisma.user.create({
    data: {
      email: `rider.gates.${suffix}@example.com`,
      name: 'Gates Rider',
      role: 'RIDER',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(riderUser.id)
  const rider = await prisma.rider.create({
    data: {
      name: 'Gates Rider',
      phone: '+15554001111',
      vehicle: 'Bike',
      userId: riderUser.id,
      storeId,
      active: true,
      approvalStatus: 'approved',
    },
  })
  riderId = rider.id
  createdRiderIds.push(riderId)

  orderNumber = `IT-ADMG-${suffix}`
  const order = await prisma.order.create({
    data: {
      number: orderNumber,
      customerId,
      storeId,
      riderId,
      status: 'out_for_delivery',
      pickupVerifiedAt: new Date(),
      pickupQuantityVerified: true,
      pickupPackageCondition: 'intact',
      deliveryType: 'express',
      paymentLabel: 'Visa',
      paymentStatus: 'paid',
      addressLine: '900 Admin Gate St',
      addressJson: { lat: 24.8607, lng: 67.0011 },
      productSubtotal: 10,
      deliveryCharge: 2,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 12,
      items: {
        create: [{ name: 'Gate Med', sku: `IT-ADMG-${suffix}`, unitPrice: 10, quantity: 1, lineTotal: 10 }],
      },
    },
  })
  orderId = order.id
  createdOrderIds.push(orderId)

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  })
  if (createdOrderIds.length) {
    await prisma.deliveryProof.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderActivity.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
  }
  if (createdRiderIds.length) {
    await prisma.rider.deleteMany({ where: { id: { in: createdRiderIds } } })
  }
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
})

test('Admin cannot mark delivered without OTP when required', async () => {
  const res = await api('POST', `/admin/orders/${orderNumber}/status`, { status: 'delivered' })
  assert.equal(res.status, 400)
  assert.match(String(res.body?.message || ''), /OTP/i)
  const db = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  assert.equal(db.status, 'out_for_delivery')
})

test('Admin cannot mark delivered with OTP but missing proof when proof required', async () => {
  await prisma.order.update({
    where: { id: orderId },
    data: {
      deliveryOtpVerifiedAt: new Date(),
      deliveryOtpHash: null,
      deliveryOtpExpiresAt: null,
    },
  })
  const res = await api('POST', `/admin/orders/${orderNumber}/status`, { status: 'delivered' })
  assert.equal(res.status, 400)
  assert.match(String(res.body?.message || ''), /proof/i)
  const db = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  assert.equal(db.status, 'out_for_delivery')
})

test('Admin can mark delivered when OTP and proof satisfy env gates', async () => {
  // Ensure OTP verified (from previous test) and attach real photo + signature + GPS proofs.
  await saveDeliveryProof({
    orderId,
    riderId,
    buffer: Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    mimeType: 'image/jpeg',
    kind: 'photo',
    lat: 24.8607,
    lng: 67.0011,
    addressJson: { lat: 24.8607, lng: 67.0011 },
  })
  await saveDeliveryProof({
    orderId,
    riderId,
    buffer: Buffer.concat([
      Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'),
      Buffer.alloc(900),
    ]),
    mimeType: 'image/png',
    kind: 'signature',
    lat: 24.8607,
    lng: 67.0011,
    addressJson: { lat: 24.8607, lng: 67.0011 },
  })

  const res = await api('POST', `/admin/orders/${orderNumber}/status`, { status: 'delivered' })
  assert.equal(res.status, 204)
  const db = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  assert.equal(db.status, 'delivered')
  assert.ok(db.deliveredAt)
})

test('Admin duplicate delivered completion is rejected', async () => {
  const res = await api('POST', `/admin/orders/${orderNumber}/status`, { status: 'delivered' })
  assert.equal(res.status, 409)
})

test('hash helper remains order-scoped (sanity)', () => {
  assert.notEqual(hashDeliveryOtp(orderId, '111111'), hashDeliveryOtp('other', '111111'))
})
