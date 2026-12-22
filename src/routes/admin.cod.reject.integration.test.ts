import assert from 'node:assert/strict'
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
let adminUser: { id: string; email: string; name: string }
let staffUser: { id: string; email: string; name: string }
let customerId = ''
let riderId = ''
let orderNumber = ''
let orderId = ''
let submissionId = ''

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []
const createdSubmissionIds: string[] = []
const createdAssignmentIds: string[] = []

function tokenFor(
  user: { id: string; email: string; name: string },
  role: 'ADMIN' | 'STAFF',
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

async function api(method: string, path: string, options: { body?: unknown; token?: string } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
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

  const passwordHash = await hashPassword('CodReject!234')
  adminUser = await prisma.user.create({
    data: {
      email: `admin.codrej.${suffix}@example.com`,
      name: 'COD Reject Admin',
      role: 'ADMIN',
      passwordHash,
    },
  })
  createdUserIds.push(adminUser.id)

  staffUser = await prisma.user.create({
    data: {
      email: `staff.codrej.${suffix}@example.com`,
      name: 'COD Reject Staff',
      role: 'STAFF',
      deskRole: 'ORDER_STAFF',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(staffUser.id)

  const assignment = await prisma.storeAssignment.create({
    data: {
      userId: staffUser.id,
      storeId,
      deskRole: 'ORDER_STAFF',
    },
  })
  createdAssignmentIds.push(assignment.id)

  const customer = await prisma.user.create({
    data: {
      email: `cust.codrej.${suffix}@example.com`,
      name: 'COD Reject Customer',
      role: 'CUSTOMER',
      passwordHash,
    },
  })
  customerId = customer.id
  createdUserIds.push(customer.id)

  const riderUser = await prisma.user.create({
    data: {
      email: `rider.codrej.${suffix}@example.com`,
      name: 'COD Reject Rider',
      role: 'RIDER',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(riderUser.id)

  const rider = await prisma.rider.create({
    data: {
      name: 'COD Reject Rider',
      phone: '+15554002222',
      vehicle: 'Bike',
      userId: riderUser.id,
      storeId,
      active: true,
      approvalStatus: 'approved',
    },
  })
  riderId = rider.id
  createdRiderIds.push(riderId)

  orderNumber = `IT-CODREJ-${suffix}`
  const order = await prisma.order.create({
    data: {
      number: orderNumber,
      customerId,
      storeId,
      riderId,
      status: 'delivered',
      deliveryType: 'express',
      paymentLabel: 'Cash on Delivery',
      paymentStatus: 'paid',
      addressLine: '12 COD Reject Ave',
      productSubtotal: 18,
      deliveryCharge: 2,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 20,
      codExpectedAmount: 20,
      codCollectedAmount: 20,
      codCollectedAt: new Date(),
      deliveredAt: new Date(),
      items: {
        create: [{ name: 'COD Reject Med', sku: `IT-CODREJ-${suffix}`, unitPrice: 18, quantity: 1, lineTotal: 18 }],
      },
    },
  })
  orderId = order.id
  createdOrderIds.push(orderId)

  const submission = await prisma.codCashSubmission.create({
    data: {
      reference: `COD-REJ-${suffix}`,
      riderId,
      storeId,
      amount: 20,
      note: 'Evening bag',
      status: 'pending',
      items: {
        create: [{ orderId, orderNumber, collectedAmount: 20 }],
      },
    },
  })
  submissionId = submission.id
  createdSubmissionIds.push(submissionId)

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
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
    await prisma.orderActivity.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
  }
  if (createdAssignmentIds.length) {
    await prisma.storeAssignment.deleteMany({ where: { id: { in: createdAssignmentIds } } })
  }
  if (createdRiderIds.length) {
    await prisma.rider.deleteMany({ where: { id: { in: createdRiderIds } } })
  }
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
})

test('ORDER_STAFF cannot reject COD submissions', async () => {
  const res = await api('POST', `/admin/cod/submissions/${submissionId}/reconcile`, {
    token: tokenFor(staffUser, 'STAFF', storeId),
    body: { verifiedAmount: 0, note: 'Cash short — bag incomplete', action: 'reject' },
  })
  assert.equal(res.status, 403)
  const db = await prisma.codCashSubmission.findUniqueOrThrow({ where: { id: submissionId } })
  assert.equal(db.status, 'pending')
})

test('Reject without reason is rejected', async () => {
  const res = await api('POST', `/admin/cod/submissions/${submissionId}/reconcile`, {
    token: tokenFor(adminUser, 'ADMIN'),
    body: { verifiedAmount: 0, note: '  ', action: 'reject' },
  })
  assert.equal(res.status, 400)
  assert.match(String(res.body?.message || ''), /reason/i)
})

test('Admin reject persists status and reason', async () => {
  const reason = 'Counted cash short by AED 20 — bag incomplete'
  const res = await api('POST', `/admin/cod/submissions/${submissionId}/reconcile`, {
    token: tokenFor(adminUser, 'ADMIN'),
    body: { verifiedAmount: 0, note: reason, action: 'reject' },
  })
  assert.equal(res.status, 200)
  assert.equal((res.body?.reconciliation as { status?: string } | undefined)?.status, 'rejected')

  const db = await prisma.codCashSubmission.findUniqueOrThrow({
    where: { id: submissionId },
    include: { reconciliation: true },
  })
  assert.equal(db.status, 'rejected')
  assert.ok(db.reconciliation)
  assert.equal(db.reconciliation!.status, 'rejected')
  assert.equal(db.reconciliation!.note, reason)
})

test('Duplicate COD reject decision returns conflict', async () => {
  const res = await api('POST', `/admin/cod/submissions/${submissionId}/reconcile`, {
    token: tokenFor(adminUser, 'ADMIN'),
    body: { verifiedAmount: 0, note: 'Try again after rejection', action: 'reject' },
  })
  assert.equal(res.status, 409)
})
