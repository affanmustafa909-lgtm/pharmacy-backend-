/**
 * Full delivery rehearsal:
 * Accept → Pickup → OTP → POD → COD
 * Asserts status sync on customer tracking + admin snapshot.
 */
import assert from 'node:assert/strict'
import { deleteTestParcelHistory } from '../testSupport/parcelCleanup.js'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { clearMailMockOutbox, getMailMockOutbox } from '../services/mail.js'

process.env.DELIVERY_OTP_REQUIRED = '1'
process.env.DELIVERY_PROOF_REQUIRED = '1'
// Rehearsal covers OTP+photo; signature/GPS are enforced separately via unit + OrderDetail gates.
process.env.DELIVERY_SIGNATURE_REQUIRED = '0'
process.env.DELIVERY_GPS_REQUIRED = '0'
process.env.SMTP_MOCK = '1'

const app = createApp()
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

let server: http.Server
let baseUrl = ''
let storeId = ''
let riderUser: { id: string; email: string; name: string }
let riderId = ''
let customerUser: { id: string; email: string; name: string }
let adminUser: { id: string; email: string; name: string }
let orderNumber = ''
let orderId = ''
let orderTotal = 0

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []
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
  options: { body?: unknown; token?: string; form?: FormData } = {},
) {
  const headers: Record<string, string> = {
    ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
  }
  let body: string | FormData | undefined
  if (options.form) {
    body = options.form
  } else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    body = JSON.stringify(options.body)
  }
  const response = await fetch(`${baseUrl}${path}`, { method, headers, body })
  const text = await response.text()
  let payload: unknown = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = text
  }
  return { status: response.status, body: payload as Record<string, any> }
}

async function readLatestOtp(number: string) {
  const mail = getMailMockOutbox()
    .slice()
    .reverse()
    .find((row) => row.subject.includes(number) || row.text.includes(number))
  assert.ok(mail, 'OTP email missing from mock outbox')
  const match = mail.text.match(/\b(\d{6})\b/)
  assert.ok(match, 'OTP digits missing from email body')
  return match[1]
}

async function customerTracking(token: string) {
  return api('GET', `/orders/${orderNumber}/tracking`, { token })
}

async function adminOrderRow(token: string) {
  const snap = await api('GET', '/admin/snapshot', { token })
  assert.equal(snap.status, 200)
  const orders = (snap.body?.orders as Array<Record<string, any>>) || []
  const row = orders.find((item) => item.id === orderNumber)
  assert.ok(row, 'Admin snapshot missing rehearsal order')
  return row
}

before(async () => {
  const store = await prisma.store.findFirst({
    where: { status: 'active' },
    orderBy: { createdAt: 'asc' },
  })
  assert.ok(store, 'Need an active store')
  storeId = store.id

  const passwordHash = await hashPassword('Rehearsal!234')

  riderUser = await prisma.user.create({
    data: {
      email: `reh.rider.${suffix}@example.com`,
      name: 'Rehearsal Rider',
      role: 'RIDER',
      phone: '+15554001111',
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
      name: 'Rehearsal Rider',
      phone: '+15554001111',
      vehicle: 'Bike',
      userId: riderUser.id,
      storeId,
      active: true,
      isPrimary: true,
      approvalStatus: 'approved',
      isOnline: true,
      onBreak: false,
      notes: 'delivery-rehearsal-it',
    },
  })
  riderId = rider.id
  createdRiderIds.push(riderId)

  customerUser = await prisma.user.create({
    data: {
      email: `reh.cust.${suffix}@example.com`,
      name: 'Rehearsal Customer',
      role: 'CUSTOMER',
      passwordHash,
      phone: '+15554002222',
      emailVerifiedAt: new Date(),
    },
  })
  createdUserIds.push(customerUser.id)

  adminUser = await prisma.user.create({
    data: {
      email: `reh.admin.${suffix}@example.com`,
      name: 'Rehearsal Admin',
      role: 'ADMIN',
      passwordHash,
    },
  })
  createdUserIds.push(adminUser.id)

  orderNumber = `IT-REH-${suffix}`
  orderTotal = 42
  const order = await prisma.order.create({
    data: {
      number: orderNumber,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'placed',
      deliveryType: 'express',
      paymentLabel: 'Cash on delivery',
      paymentStatus: 'unpaid',
      addressLine: '900 Rehearsal Road',
      productSubtotal: 40,
      deliveryCharge: 2,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: orderTotal,
      codExpectedAmount: orderTotal,
      items: {
        create: [
          {
            name: 'Rehearsal Med',
            sku: `IT-REH-MED-${suffix}`,
            unitPrice: 40,
            quantity: 1,
            lineTotal: 40,
          },
        ],
      },
      activities: {
        create: [
          { label: 'Order placed', detail: 'rehearsal', actor: 'system' },
          { label: 'Rider assigned', detail: 'Rehearsal Rider', actor: 'system' },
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
    await prisma.deliveryProof.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderActivity.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.customerNotification.deleteMany({ where: { customerId: customerUser.id } })
    await deleteTestParcelHistory(createdOrderIds)
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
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

test('Complete delivery rehearsal: Accept → Pickup → OTP → POD → COD with portal/app sync', async () => {
  const riderToken = tokenFor(riderUser, 'RIDER', storeId)
  const customerToken = tokenFor(customerUser, 'CUSTOMER')
  const adminToken = tokenFor(adminUser, 'ADMIN')
  clearMailMockOutbox()

  // 1) Accept order
  const accepted = await api('POST', `/rider/orders/${orderNumber}/confirm`, {
    token: riderToken,
    body: {},
  })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.body?.status, 'preparing')

  let tracking = await customerTracking(customerToken)
  assert.equal(tracking.status, 200)
  assert.equal(tracking.body?.status, 'preparing')
  assert.equal(tracking.body?.assignmentStatus, 'assigned')
  assert.equal(tracking.body?.paymentStatus, 'unpaid')
  assert.equal(tracking.body?.cod?.isCod, true)

  let admin = await adminOrderRow(adminToken)
  assert.equal(admin.status, 'preparing')
  assert.equal(admin.paymentStatus, 'unpaid')

  // 2) Verify pharmacy handover barcode, then pickup
  const pickupCodeOk = await api('POST', `/rider/orders/${orderNumber}/verify-pickup`, {
    token: riderToken,
    body: { code: orderNumber, itemQuantities: [{ sku: `IT-REH-MED-${suffix}`, actualQuantity: 1 }], condition: 'intact' },
  })
  assert.equal(pickupCodeOk.status, 200, JSON.stringify(pickupCodeOk.body))
  const picked = await api('POST', `/rider/orders/${orderNumber}/pickup`, {
    token: riderToken,
    body: {},
  })
  assert.equal(picked.status, 200)
  assert.equal(picked.body?.status, 'out_for_delivery')

  tracking = await customerTracking(customerToken)
  assert.equal(tracking.body?.status, 'out_for_delivery')
  admin = await adminOrderRow(adminToken)
  assert.equal(admin.status, 'out_for_delivery')

  // Block complete before OTP + POD
  const blocked = await api('POST', `/rider/orders/${orderNumber}/deliver`, {
    token: riderToken,
    body: { collectedAmount: orderTotal },
  })
  assert.equal(blocked.status, 400)

  // 3) Verify delivery OTP
  const arrived = await api('POST', `/rider/orders/${orderNumber}/arrive`, {
    token: riderToken,
    body: {},
  })
  assert.equal(arrived.status, 200)
  assert.equal(arrived.body?.sent, true)

  const otp = await readLatestOtp(orderNumber)
  const verified = await api('POST', `/rider/orders/${orderNumber}/otp/verify`, {
    token: riderToken,
    body: { code: otp },
  })
  assert.equal(verified.status, 200)
  assert.equal(verified.body?.verified, true)

  tracking = await customerTracking(customerToken)
  assert.equal(tracking.body?.deliveryVerification?.otpVerified, true)
  assert.equal(tracking.body?.deliveryVerification?.otpRequired, true)
  admin = await adminOrderRow(adminToken)
  assert.equal(admin.deliveryVerification?.otpVerified, true)

  // Still blocked without POD when proof required
  const stillBlocked = await api('POST', `/rider/orders/${orderNumber}/deliver`, {
    token: riderToken,
    body: { collectedAmount: orderTotal },
  })
  assert.equal(stillBlocked.status, 400)

  // 4) Upload proof of delivery
  const form = new FormData()
  form.append(
    'photo',
    new Blob([Uint8Array.from([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }),
    'pod.jpg',
  )
  const proof = await api('POST', `/rider/orders/${orderNumber}/proof`, {
    token: riderToken,
    form,
  })
  assert.equal(proof.status, 201)
  assert.ok(proof.body?.proof?.id)

  tracking = await customerTracking(customerToken)
  assert.ok((tracking.body?.deliveryVerification?.proofCount ?? 0) >= 1)
  assert.equal(tracking.body?.deliveryVerification?.proofRequired, true)
  admin = await adminOrderRow(adminToken)
  assert.ok((admin.deliveryVerification?.proofCount ?? 0) >= 1)

  // 5) Complete COD delivery
  const delivered = await api('POST', `/rider/orders/${orderNumber}/deliver`, {
    token: riderToken,
    body: { collectedAmount: orderTotal, note: 'Cash counted' },
  })
  assert.equal(delivered.status, 200)
  assert.equal(delivered.body?.status, 'delivered')
  assert.equal(delivered.body?.cod?.collectedAmount, orderTotal)

  tracking = await customerTracking(customerToken)
  assert.equal(tracking.body?.status, 'delivered')
  assert.equal(tracking.body?.paymentStatus, 'paid')
  assert.equal(tracking.body?.cod?.collectedAmount, orderTotal)
  assert.equal(tracking.body?.deliveryVerification?.otpVerified, true)
  assert.ok((tracking.body?.deliveryVerification?.proofCount ?? 0) >= 1)
  assert.ok(tracking.body?.deliveredAt)

  admin = await adminOrderRow(adminToken)
  assert.equal(admin.status, 'delivered')
  assert.equal(admin.paymentStatus, 'paid')
  assert.equal(admin.codCollectedAmount, orderTotal)
  assert.equal(admin.deliveryVerification?.otpVerified, true)
  assert.ok((admin.deliveryVerification?.proofCount ?? 0) >= 1)

  const db = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
  assert.equal(db.status, 'delivered')
  assert.equal(db.paymentStatus, 'paid')
  assert.ok(db.deliveryOtpVerifiedAt)
  assert.ok(db.codCollectedAt)
  assert.equal(Number(db.codCollectedAmount), orderTotal)
})
