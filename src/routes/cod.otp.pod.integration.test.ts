import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { hashDeliveryOtp } from '../services/deliveryOtp.js'
import { clearMailMockOutbox, getMailMockOutbox } from '../services/mail.js'

process.env.DELIVERY_OTP_REQUIRED = '1'
process.env.DELIVERY_PROOF_REQUIRED = '0'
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
let otherRiderUser: { id: string; email: string; name: string }
let otherRiderId = ''
let customerUser: { id: string; email: string; name: string }
let adminUser: { id: string; email: string; name: string }
let codOrderNumber = ''
let codOrderId = ''
let onlineOrderNumber = ''

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []
const createdSubmissionIds: string[] = []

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

async function readLatestOtp(orderNumber: string) {
  const note = await prisma.customerNotification.findFirst({
    where: { type: 'delivery_otp', body: { contains: orderNumber } },
    orderBy: { createdAt: 'desc' },
  })
  assert.ok(note, 'customer OTP notification missing')
  // In-app body must not include the OTP digits (email is the channel).
  assert.equal(/\b\d{6}\b/.test(note.body), false)
  const data = note.data as Record<string, unknown>
  assert.equal(data?.kind, 'delivery_otp')
  assert.equal(data?.otp, undefined)
  assert.equal(data?.code, undefined)

  const mail = getMailMockOutbox()
    .slice()
    .reverse()
    .find((row) => row.subject.includes(orderNumber) || row.text.includes(orderNumber))
  assert.ok(mail, 'OTP email missing from mock outbox')
  const match = mail.text.match(/\b(\d{6})\b/)
  assert.ok(match, 'OTP digits missing from email body')
  return match[1]
}

before(async () => {
  const store = await prisma.store.findFirst({ where: { status: 'active' }, orderBy: { createdAt: 'asc' } })
  assert.ok(store)
  storeId = store.id
  const passwordHash = await hashPassword('CodOtpPod!234')

  riderUser = await prisma.user.create({
    data: {
      email: `cod.rider.${suffix}@example.com`,
      name: 'COD Rider',
      role: 'RIDER',
      phone: '+15553001111',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(riderUser.id)
  const rider = await prisma.rider.create({
    data: {
      name: 'COD Rider',
      phone: '+15553001111',
      vehicle: 'Bike',
      userId: riderUser.id,
      storeId,
      active: true,
      approvalStatus: 'approved',
    },
  })
  riderId = rider.id
  createdRiderIds.push(riderId)

  otherRiderUser = await prisma.user.create({
    data: {
      email: `cod.other.${suffix}@example.com`,
      name: 'Other COD Rider',
      role: 'RIDER',
      phone: '+15553002222',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(otherRiderUser.id)
  const other = await prisma.rider.create({
    data: {
      name: 'Other COD Rider',
      phone: '+15553002222',
      vehicle: 'Bike',
      userId: otherRiderUser.id,
      storeId,
      active: true,
      approvalStatus: 'approved',
    },
  })
  otherRiderId = other.id
  createdRiderIds.push(otherRiderId)

  customerUser = await prisma.user.create({
    data: {
      email: `cod.cust.${suffix}@example.com`,
      name: 'COD Customer',
      role: 'CUSTOMER',
      passwordHash,
      phone: '+15553003333',
    },
  })
  createdUserIds.push(customerUser.id)

  adminUser = await prisma.user.create({
    data: {
      email: `cod.admin.${suffix}@example.com`,
      name: 'COD Admin',
      role: 'ADMIN',
      passwordHash,
    },
  })
  createdUserIds.push(adminUser.id)

  codOrderNumber = `IT-COD-${suffix}`
  const codOrder = await prisma.order.create({
    data: {
      number: codOrderNumber,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'out_for_delivery',
      pickupVerifiedAt: new Date(),
      pickupQuantityVerified: true,
      pickupPackageCondition: 'intact',
      deliveryType: 'express',
      paymentLabel: 'Cash on delivery',
      paymentStatus: 'unpaid',
      addressLine: '700 COD Ave',
      productSubtotal: 18,
      deliveryCharge: 2,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 20,
      codExpectedAmount: 20,
      items: {
        create: [{ name: 'COD Med', sku: `IT-COD-${suffix}`, unitPrice: 18, quantity: 1, lineTotal: 18 }],
      },
    },
  })
  codOrderId = codOrder.id
  createdOrderIds.push(codOrderId)

  onlineOrderNumber = `IT-ONL-${suffix}`
  const online = await prisma.order.create({
    data: {
      number: onlineOrderNumber,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'delivered',
      deliveryType: 'express',
      paymentLabel: 'Visa',
      paymentStatus: 'paid',
      addressLine: '701 Card Ave',
      productSubtotal: 10,
      deliveryCharge: 2,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 12,
      deliveredAt: new Date(),
      items: {
        create: [{ name: 'Card Med', sku: `IT-ONL-${suffix}`, unitPrice: 10, quantity: 1, lineTotal: 10 }],
      },
    },
  })
  createdOrderIds.push(online.id)

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addr.port}`
})

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  })
  if (createdSubmissionIds.length) {
    await prisma.codReconciliation.deleteMany({ where: { submissionId: { in: createdSubmissionIds } } })
    await prisma.codCashSubmissionItem.deleteMany({ where: { submissionId: { in: createdSubmissionIds } } })
    await prisma.codCashSubmission.deleteMany({ where: { id: { in: createdSubmissionIds } } })
  }
  if (createdOrderIds.length) {
    await prisma.deliveryProof.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderActivity.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.customerNotification.deleteMany({ where: { customerId: customerUser.id } })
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

test('OTP: unauthorized rider blocked; incorrect/expired/duplicate handled; correct verifies', async () => {
  const riderToken = tokenFor(riderUser, 'RIDER', storeId)
  const otherToken = tokenFor(otherRiderUser, 'RIDER', storeId)
  clearMailMockOutbox()

  const denied = await api('POST', `/rider/orders/${codOrderNumber}/otp/request`, { token: otherToken })
  assert.equal(denied.status, 404)

  const sent = await api('POST', `/rider/orders/${codOrderNumber}/otp/request`, { token: riderToken })
  assert.equal(sent.status, 200)
  assert.equal(sent.body?.sent, true)
  assert.equal(sent.body?.code, undefined)
  assert.equal(sent.body?.channel, 'email')

  const code = await readLatestOtp(codOrderNumber)

  const wrong = await api('POST', `/rider/orders/${codOrderNumber}/otp/verify`, {
    token: riderToken,
    body: { code: '000000' },
  })
  assert.equal(wrong.status, 400)

  // Force expiry
  await prisma.order.update({
    where: { id: codOrderId },
    data: { deliveryOtpExpiresAt: new Date(Date.now() - 1000) },
  })
  const expired = await api('POST', `/rider/orders/${codOrderNumber}/otp/verify`, {
    token: riderToken,
    body: { code },
  })
  assert.equal(expired.status, 400)

  // Re-issue and verify
  await prisma.order.update({
    where: { id: codOrderId },
    data: { deliveryOtpSentAt: new Date(Date.now() - 120_000) },
  })
  const resent = await api('POST', `/rider/orders/${codOrderNumber}/otp/request`, { token: riderToken })
  assert.equal(resent.status, 200)
  const freshCode = await readLatestOtp(codOrderNumber)

  const ok = await api('POST', `/rider/orders/${codOrderNumber}/otp/verify`, {
    token: riderToken,
    body: { code: freshCode },
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.body?.verified, true)

  const dup = await api('POST', `/rider/orders/${codOrderNumber}/otp/verify`, {
    token: riderToken,
    body: { code: freshCode },
  })
  assert.equal(dup.status, 409)

  const db = await prisma.order.findUniqueOrThrow({ where: { id: codOrderId } })
  assert.ok(db.deliveryOtpVerifiedAt)
  assert.equal(db.deliveryOtpHash, null)
})

test('Deliver requires OTP when enabled; COD collect; online excluded from wallet', async () => {
  const riderToken = tokenFor(riderUser, 'RIDER', storeId)

  // Order already OTP-verified from previous test.
  const deliver = await api('POST', `/rider/orders/${codOrderNumber}/deliver`, {
    token: riderToken,
    body: { collectedAmount: 20 },
  })
  assert.equal(deliver.status, 200)
  assert.equal(deliver.body?.status, 'delivered')

  const again = await api('POST', `/rider/orders/${codOrderNumber}/deliver`, {
    token: riderToken,
    body: { collectedAmount: 20 },
  })
  assert.ok(again.status === 400 || again.status === 409)

  const wallet = await api('GET', '/rider/cod/wallet', { token: riderToken })
  assert.equal(wallet.status, 200)
  const eligible = (wallet.body?.eligible as Array<{ orderNumber: string }>) || []
  assert.ok(eligible.some((row) => row.orderNumber === codOrderNumber))
  assert.ok(!eligible.some((row) => row.orderNumber === onlineOrderNumber))
})

test('COD submission duplicate prevention; wrong rider blocked; reconcile once', async () => {
  const riderToken = tokenFor(riderUser, 'RIDER', storeId)
  const otherToken = tokenFor(otherRiderUser, 'RIDER', storeId)
  const adminToken = tokenFor(adminUser, 'ADMIN')

  const stolen = await api('POST', '/rider/cod/submissions', {
    token: otherToken,
    body: { orderNumbers: [codOrderNumber] },
  })
  assert.equal(stolen.status, 400)

  const first = await api('POST', '/rider/cod/submissions', {
    token: riderToken,
    body: { orderNumbers: [codOrderNumber], note: 'Evening bag' },
  })
  assert.equal(first.status, 201)
  const submissionId = String(first.body?.submission?.id)
  createdSubmissionIds.push(submissionId)
  assert.equal(Number(first.body?.submission?.amount), 20)

  const dup = await api('POST', '/rider/cod/submissions', {
    token: riderToken,
    body: { orderNumbers: [codOrderNumber] },
  })
  assert.equal(dup.status, 409)

  const list = await api('GET', '/admin/cod/submissions', { token: adminToken })
  assert.equal(list.status, 200)
  assert.ok(((list.body?.submissions as unknown[]) || []).some((row: any) => row.id === submissionId))

  const badAmount = await api('POST', `/admin/cod/submissions/${submissionId}/reconcile`, {
    token: adminToken,
    body: { verifiedAmount: -1 },
  })
  assert.equal(badAmount.status, 400)

  const recon = await api('POST', `/admin/cod/submissions/${submissionId}/reconcile`, {
    token: adminToken,
    body: { verifiedAmount: 20, note: 'Counted' },
  })
  assert.equal(recon.status, 200)
  assert.equal(recon.body?.reconciliation?.status, 'matched')

  const reconDup = await api('POST', `/admin/cod/submissions/${submissionId}/reconcile`, {
    token: adminToken,
    body: { verifiedAmount: 20 },
  })
  assert.equal(reconDup.status, 409)
})

test('hashDeliveryOtp is deterministic and order-scoped', () => {
  const a = hashDeliveryOtp('order-a', '123456')
  const b = hashDeliveryOtp('order-a', '123456')
  const c = hashDeliveryOtp('order-b', '123456')
  assert.equal(a, b)
  assert.notEqual(a, c)
})
