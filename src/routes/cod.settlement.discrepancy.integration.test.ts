import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { createCodCashSubmission, createRiderDailySettlement } from '../services/codCash.js'

process.env.DELIVERY_OTP_REQUIRED = '0'
process.env.DELIVERY_PROOF_REQUIRED = '0'
process.env.DELIVERY_SIGNATURE_REQUIRED = '0'
process.env.DELIVERY_GPS_REQUIRED = '0'

const app = createApp()
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

let server: http.Server
let baseUrl = ''
let storeId = ''
let otherStoreId = ''
let adminUser: { id: string; email: string; name: string }
let storeAdminUser: { id: string; email: string; name: string }
let riderAUser: { id: string; email: string; name: string }
let riderAId = ''
let riderBUser: { id: string; email: string; name: string }
let customerUser: { id: string; email: string; name: string }

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []
const createdTxnIds: string[] = []
const disposableDatabaseConfirmed = process.env.HERA_DISPOSABLE_TEST_DB === 'confirmed'

function tokenFor(
  user: { id: string; email: string; name: string },
  role: 'CUSTOMER' | 'RIDER' | 'ADMIN' | 'STAFF',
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
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.form ? options.form : options.body ? JSON.stringify(options.body) : undefined,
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
  assert.ok(disposableDatabaseConfirmed, 'COD integration tests require a confirmed disposable test database')
  const stores = await prisma.store.findMany({
    where: { status: 'active' },
    orderBy: { createdAt: 'asc' },
    take: 2,
  })
  assert.ok(stores.length >= 2, 'Need at least 2 active stores in local DB')
  storeId = stores[0].id
  otherStoreId = stores[1].id

  const passwordHash = await hashPassword('TestCod2!234')

  adminUser = await prisma.user.create({
    data: { email: `adm.c2.${suffix}@example.com`, name: 'COD2 Admin', role: 'ADMIN', passwordHash },
  })
  createdUserIds.push(adminUser.id)

  storeAdminUser = await prisma.user.create({
    data: {
      email: `st.c2.${suffix}@example.com`,
      name: 'COD2 StoreMgr',
      role: 'STAFF',
      deskRole: 'STORE_MANAGER',
      storeId: otherStoreId,
      passwordHash,
      assignments: { create: { storeId: otherStoreId, deskRole: 'STORE_MANAGER' } },
    },
  })
  createdUserIds.push(storeAdminUser.id)

  riderAUser = await prisma.user.create({
    data: { email: `ra.c2.${suffix}@example.com`, name: 'COD2 Rider A', role: 'RIDER', storeId, passwordHash },
  })
  createdUserIds.push(riderAUser.id)
  const rA = await prisma.rider.create({
    data: { storeId, userId: riderAUser.id, name: 'COD2 Rider A', phone: '+15550009101', vehicle: 'Bike', active: true, approvalStatus: 'approved', isOnline: true },
  })
  riderAId = rA.id
  createdRiderIds.push(rA.id)

  riderBUser = await prisma.user.create({
    data: { email: `rb.c2.${suffix}@example.com`, name: 'COD2 Rider B', role: 'RIDER', storeId, passwordHash },
  })
  createdUserIds.push(riderBUser.id)
  const rB = await prisma.rider.create({
    data: { storeId, userId: riderBUser.id, name: 'COD2 Rider B', phone: '+15550009102', vehicle: 'Bike', active: true, approvalStatus: 'approved', isOnline: true },
  })
  createdRiderIds.push(rB.id)

  customerUser = await prisma.user.create({
    data: { email: `cust.c2.${suffix}@example.com`, name: 'COD2 Cust', role: 'CUSTOMER', passwordHash, emailVerifiedAt: new Date() },
  })
  createdUserIds.push(customerUser.id)

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      resolve()
    })
  })
})

after(async () => {
  if (!disposableDatabaseConfirmed) return
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  await prisma.codDiscrepancyReport.deleteMany({ where: { riderId: { in: createdRiderIds } } }).catch(() => undefined)
  await prisma.codDailySettlement.deleteMany({ where: { riderId: { in: createdRiderIds } } }).catch(() => undefined)
  const subs = await prisma.codCashSubmission.findMany({ where: { riderId: { in: createdRiderIds } }, select: { id: true } })
  const subIds = subs.map((s) => s.id)
  if (subIds.length) {
    await prisma.codReconciliation.deleteMany({ where: { submissionId: { in: subIds } } }).catch(() => undefined)
    await prisma.codCashSubmissionItem.deleteMany({ where: { submissionId: { in: subIds } } }).catch(() => undefined)
    await prisma.codCashSubmission.deleteMany({ where: { id: { in: subIds } } }).catch(() => undefined)
  }
  if (createdOrderIds.length) {
    await prisma.orderActivity.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => undefined)
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } }).catch(() => undefined)
  }
  if (createdTxnIds.length) {
    await prisma.paymentTransaction.deleteMany({ where: { id: { in: createdTxnIds } } }).catch(() => undefined)
  }
  await prisma.notice.deleteMany({ where: { title: { contains: suffix } } }).catch(() => undefined)
  if (createdRiderIds.length) await prisma.rider.deleteMany({ where: { id: { in: createdRiderIds } } }).catch(() => undefined)
  if (createdUserIds.length) {
    await prisma.storeAssignment.deleteMany({ where: { userId: { in: createdUserIds } } }).catch(() => undefined)
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => undefined)
  }
  await prisma.$disconnect()
})

async function makeOrder(tag: string, opts: {
  paymentLabel: string
  paymentStatus: 'unpaid' | 'paid'
  txnStatus?: 'pending' | 'processing' | 'succeeded' | 'failed'
  total?: number
  rider?: string
  store?: string
  collected?: boolean
}) {
  let paymentTransactionId: string | null = null
  if (opts.txnStatus) {
    const txn = await prisma.paymentTransaction.create({
      data: {
        transactionId: `TXN-${tag}-${suffix}`,
        customerId: customerUser.id,
        amount: opts.total ?? 250,
        method: 'debit_card',
        status: opts.txnStatus,
        idempotencyKey: `IDEMP-${tag}-${suffix}`,
      },
    })
    paymentTransactionId = txn.id
    createdTxnIds.push(txn.id)
  }
  const order = await prisma.order.create({
    data: {
      number: `C2-${tag}-${suffix}`,
      customerId: customerUser.id,
      storeId: opts.store ?? storeId,
      riderId: opts.rider ?? riderAId,
      status: opts.collected ? 'delivered' : 'out_for_delivery',
      ...(opts.collected ? { codCollectedAt: new Date(), codCollectedAmount: opts.total ?? 250, deliveredAt: new Date() } : {}),
      pickupVerifiedAt: new Date(),
      pickupQuantityVerified: true,
      pickupPackageCondition: 'intact',
      deliveryType: 'express',
      paymentLabel: opts.paymentLabel,
      paymentStatus: opts.paymentStatus,
      paymentTransactionId,
      codExpectedAmount: opts.paymentLabel === 'Cash on Delivery' ? (opts.total ?? 250) : null,
      addressLine: '123 Test St',
      productSubtotal: opts.total ?? 250,
      deliveryCharge: 0,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: opts.total ?? 250,
    },
  })
  createdOrderIds.push(order.id)
  return order
}

test('Trusted payment verification blocks pending/failed/unverified online transactions and allows valid COD + succeeded online', async () => {
  const riderToken = tokenFor(riderAUser, 'RIDER', storeId)

  const pendingOrder = await makeOrder('PEND', { paymentLabel: 'Debit Card', paymentStatus: 'unpaid', txnStatus: 'pending' })
  const rPend = await api('POST', `/rider/orders/${pendingOrder.number}/deliver`, { token: riderToken, body: {} })
  assert.equal(rPend.status, 409)
  assert.equal(rPend.body?.code, 'PAYMENT_PENDING')

  const failedOrder = await makeOrder('FAIL', { paymentLabel: 'Debit Card', paymentStatus: 'unpaid', txnStatus: 'failed' })
  const rFail = await api('POST', `/rider/orders/${failedOrder.number}/deliver`, { token: riderToken, body: {} })
  assert.equal(rFail.status, 409)
  assert.equal(rFail.body?.code, 'PAYMENT_FAILED')

  const missingTxnOrder = await makeOrder('MISS', { paymentLabel: 'Debit Card', paymentStatus: 'paid' })
  const rMiss = await api('POST', `/rider/orders/${missingTxnOrder.number}/deliver`, { token: riderToken, body: {} })
  assert.equal(rMiss.status, 409)
  assert.equal(rMiss.body?.code, 'PAYMENT_UNVERIFIED')

  const paidOrder = await makeOrder('PAID', { paymentLabel: 'Debit Card', paymentStatus: 'paid', txnStatus: 'succeeded' })
  const rPaidCod = await api('POST', `/rider/orders/${paidOrder.number}/deliver`, { token: riderToken, body: { collectedAmount: 250 } })
  assert.equal(rPaidCod.status, 400)
  const rPaidOk = await api('POST', `/rider/orders/${paidOrder.number}/deliver`, { token: riderToken, body: {} })
  assert.equal(rPaidOk.status, 200)

  const codOrder = await makeOrder('COD1', { paymentLabel: 'Cash on Delivery', paymentStatus: 'unpaid', total: 300 })
  const rWrongAmt = await api('POST', `/rider/orders/${codOrder.number}/deliver`, { token: riderToken, body: { collectedAmount: 290 } })
  assert.equal(rWrongAmt.status, 400)

  const rCodOk = await api('POST', `/rider/orders/${codOrder.number}/deliver`, { token: riderToken, body: { collectedAmount: 300 } })
  assert.equal(rCodOk.status, 200)

  // Duplicate collection blocked
  const rDup = await api('POST', `/rider/orders/${codOrder.number}/deliver`, { token: riderToken, body: { collectedAmount: 300 } })
  assert.equal(rDup.status, 409)
  assert.equal(rDup.body?.code, 'COD_ALREADY_COLLECTED')
})

test('Cash ledger, submissions, reconciliation, daily settlement, discrepancies, and cross-rider/store isolation', async () => {
  const riderAToken = tokenFor(riderAUser, 'RIDER', storeId)
  const riderBToken = tokenFor(riderBUser, 'RIDER', storeId)
  const adminToken = tokenFor(adminUser, 'ADMIN')
  const otherStoreToken = tokenFor(storeAdminUser, 'STAFF', otherStoreId)

  const cod2 = await makeOrder('COD2', { paymentLabel: 'Cash on Delivery', paymentStatus: 'unpaid', total: 200 })
  await api('POST', `/rider/orders/${cod2.number}/deliver`, { token: riderAToken, body: { collectedAmount: 200 } })

  // Wallet balance check (300 from COD1 + 200 from COD2 = 500)
  const wallet1 = await api('GET', '/rider/cod/wallet', { token: riderAToken })
  assert.equal(wallet1.status, 200)
  assert.equal(wallet1.body?.unsubmittedTotal, 500)

  // Rider B sees 0, cannot submit Rider A's orders
  const walletB = await api('GET', '/rider/cod/wallet', { token: riderBToken })
  assert.equal(walletB.body?.unsubmittedTotal, 0)
  const stealSub = await api('POST', '/rider/cod/submissions', {
    token: riderBToken,
    body: { orderNumbers: [cod2.number] },
  })
  assert.equal(stealSub.status, 400)

  // Concurrent submissions for cod2 — only 1 succeeds
  const [sub1, sub2] = await Promise.all([
    api('POST', '/rider/cod/submissions', { token: riderAToken, body: { orderNumbers: [cod2.number] } }),
    api('POST', '/rider/cod/submissions', { token: riderAToken, body: { orderNumbers: [cod2.number] } }),
  ])
  const statuses = [sub1.status, sub2.status].sort()
  assert.deepEqual(statuses, [201, 409])

  const createdSub = (sub1.status === 201 ? sub1.body?.submission : sub2.body?.submission) as { id: string }

  // Cross-store admin cannot reconcile
  const crossRec = await api('POST', `/admin/cod/submissions/${createdSub.id}/reconcile`, {
    token: otherStoreToken,
    body: { verifiedAmount: 200, action: 'reconcile' },
  })
  assert.equal(crossRec.status, 403)

  // Daily settlement preview & close-out
  const preview = await api('GET', '/rider/cod/settlement/preview', { token: riderAToken })
  assert.equal(preview.status, 200)
  const pObj = preview.body?.preview as { collectedCod: number; submittedCash: number; remainingCash: number }
  assert.equal(pObj.collectedCod, 500)
  assert.equal(pObj.submittedCash, 200)
  assert.equal(pObj.remainingCash, 300)

  const outstanding = await api('POST', '/rider/cod/settlements', { token: riderAToken, body: {} })
  assert.equal(outstanding.status, 409)
  assert.equal(outstanding.body?.code, 'SETTLEMENT_CASH_OUTSTANDING')
  const remainingSub = await api('POST', '/rider/cod/submissions', {
    token: riderAToken, body: { orderNumbers: [`C2-COD1-${suffix}`] },
  })
  assert.equal(remainingSub.status, 201)
  const remainingSubId = (remainingSub.body?.submission as { id: string }).id
  const settle1 = await api('POST', '/rider/cod/settlements', { token: riderAToken, body: { note: 'End of day' } })
  assert.equal(settle1.status, 201)
  const settleDup = await api('POST', '/rider/cod/settlements', { token: riderAToken, body: {} })
  assert.equal(settleDup.status, 409)
  assert.equal(settleDup.body?.code, 'SETTLEMENT_ALREADY_CLOSED')

  const settlementId = (settle1.body?.settlement as { id: string }).id
  const crossSettle = await api('POST', `/admin/cod/settlements/${settlementId}/review`, {
    token: otherStoreToken,
    body: { action: 'approve' },
  })
  assert.equal(crossSettle.status, 403)

  const pendingApproval = await api('POST', `/admin/cod/settlements/${settlementId}/review`, {
    token: adminToken, body: { action: 'approve' },
  })
  assert.equal(pendingApproval.status, 409)
  assert.equal(pendingApproval.body?.code, 'SETTLEMENT_RECONCILIATION_REQUIRED')
  for (const [id, amount] of [[createdSub.id, 200], [remainingSubId, 300]] as const) {
    const reconciled = await api('POST', `/admin/cod/submissions/${id}/reconcile`, {
      token: adminToken, body: { action: 'reconcile', verifiedAmount: amount },
    })
    assert.equal(reconciled.status, 200)
  }

  const approveSettle = await api('POST', `/admin/cod/settlements/${settlementId}/review`, {
    token: adminToken,
    body: { action: 'approve', note: 'Verified' },
  })
  assert.equal(approveSettle.status, 200)

  // Structured discrepancy with evidence upload
  const badDisc = await api('POST', '/rider/cod/discrepancies', {
    token: riderAToken,
    body: { category: 'short_cash', explanation: 'ab' },
  })
  assert.equal(badDisc.status, 400)

  const form = new FormData()
  form.append('category', 'short_cash')
  form.append('orderNumber', cod2.number)
  form.append('explanation', 'Customer gave torn note short by 20')
  form.append('evidence', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xd9, 1, 2, 3])], { type: 'image/jpeg' }), 'ev.jpg')
  const discRes = await api('POST', '/rider/cod/discrepancies', { token: riderAToken, form })
  assert.equal(discRes.status, 201)
  const discId = (discRes.body?.discrepancy as { id: string }).id

  // Duplicate open discrepancy blocked
  const dupDisc = await api('POST', '/rider/cod/discrepancies', {
    token: riderAToken,
    body: { category: 'short_cash', orderNumber: cod2.number, explanation: 'Duplicate attempt' },
  })
  assert.equal(dupDisc.status, 409)

  // Rider B cannot access Rider A's discrepancy evidence
  const evSteal = await api('GET', `/rider/cod/discrepancies/${discId}/evidence`, { token: riderBToken })
  assert.equal(evSteal.status, 404)

  // Cross-store admin cannot review discrepancy
  const crossDisc = await api('POST', `/admin/cod/discrepancies/${discId}/review`, {
    token: otherStoreToken,
    body: { status: 'resolved', adminNote: 'Cross store' },
  })
  assert.equal(crossDisc.status, 403)

  // Super Admin resolves discrepancy
  const resDisc = await api('POST', `/admin/cod/discrepancies/${discId}/review`, {
    token: adminToken,
    body: { status: 'resolved', adminNote: 'Adjusted in store log' },
  })
  assert.equal(resDisc.status, 200)
  assert.equal((resDisc.body?.discrepancy as { status: string }).status, 'resolved')
})

test('settlements and cash changes remain independent by rider, pharmacy and business day', async () => {
  const user = await prisma.user.create({ data: { email: `multi.${suffix}@example.com`, name: 'Multi rider', role: 'RIDER', storeId, passwordHash: 'test-only' } })
  createdUserIds.push(user.id)
  const rider = await prisma.rider.create({ data: { userId: user.id, name: 'Multi rider', phone: '0000000000', storeId, active: true, approvalStatus: 'approved' } })
  createdRiderIds.push(rider.id)
  const a = await makeOrder('MULTI-A', { paymentLabel: 'Cash on Delivery', paymentStatus: 'unpaid', total: 100, rider: rider.id, collected: true })
  const b = await makeOrder('MULTI-B', { paymentLabel: 'Cash on Delivery', paymentStatus: 'unpaid', total: 200, rider: rider.id, store: otherStoreId, collected: true })
  await prisma.rider.update({ where: { id: rider.id }, data: { storeId: otherStoreId } })
  const token = tokenFor(user, 'RIDER', storeId)
  const adminToken = tokenFor(adminUser, 'ADMIN')
  const prior = await makeOrder('MULTI-PRIOR', { paymentLabel: 'Cash on Delivery', paymentStatus: 'unpaid', total: 10, rider: rider.id, collected: true })
  await prisma.order.update({ where: { id: prior.id }, data: { codCollectedAt: new Date(Date.now() - 86400000) } })
  const mixedDays = await api('POST', '/rider/cod/submissions', { token, body: { orderNumbers: [a.number, prior.number] } })
  assert.equal(mixedDays.status, 400)
  const previewA = await api('GET', `/rider/cod/settlement/preview?storeId=${storeId}`, { token })
  assert.equal(previewA.status, 200)
  assert.equal((previewA.body?.preview as { collectedCod: number }).collectedCod, 100)
  const mixed = await api('POST', '/rider/cod/submissions', { token, body: { orderNumbers: [a.number, b.number] } })
  assert.equal(mixed.status, 400)
  const [subA, subB] = await Promise.all([a, b].map((order) =>
    api('POST', '/rider/cod/submissions', { token, body: { orderNumbers: [order.number] } })))
  assert.equal(subA.status, 201)
  assert.equal(subB.status, 201)
  const [first, duplicate, second] = await Promise.all([storeId, storeId, otherStoreId].map((scope) =>
    api('POST', '/rider/cod/settlements', { token, body: { storeId: scope } })))
  assert.deepEqual([first.status, duplicate.status].sort(), [201, 409])
  assert.equal(second.status, 201)
  const sa = (first.status === 201 ? first : duplicate).body?.settlement as { id: string; storeId: string; collectedCod: number }
  const sb = second.body?.settlement as typeof sa
  assert.equal(sa.storeId, storeId)
  assert.equal(sa.collectedCod, 100)
  assert.equal(sb.storeId, otherStoreId)
  assert.equal(sb.collectedCod, 200)
  const previewB = await api('GET', `/rider/cod/settlement/preview?storeId=${otherStoreId}`, { token })
  const existingB = (previewB.body?.preview as { existingSettlement: { storeId: string; storeName: string } }).existingSettlement
  assert.equal(existingB.storeId, otherStoreId)
  assert.ok(existingB.storeName)
  for (const [sub, amount] of [[subA, 100], [subB, 200]] as const) {
    const id = (sub.body?.submission as { id: string }).id
    const result = await api('POST', `/admin/cod/submissions/${id}/reconcile`, { token: adminToken, body: { verifiedAmount: amount } })
    assert.equal(result.status, 200)
  }
  for (const settlement of [sa, sb]) {
    const result = await api('POST', `/admin/cod/settlements/${settlement.id}/review`, { token: adminToken, body: { action: 'approve' } })
    assert.equal(result.status, 200)
  }
  const later = await makeOrder('MULTI-LATER', { paymentLabel: 'Cash on Delivery', paymentStatus: 'unpaid', total: 25, rider: rider.id, store: otherStoreId })
  const delivery = await api('POST', `/rider/orders/${later.number}/deliver`, { token, body: { collectedAmount: 25 } })
  assert.equal(delivery.status, 200)
  assert.equal((await prisma.codDailySettlement.findUniqueOrThrow({ where: { id: sa.id } })).status, 'approved')
  const reopened = await prisma.codDailySettlement.findUniqueOrThrow({ where: { id: sb.id } })
  assert.equal(reopened.status, 'submitted')
  assert.equal(Number(reopened.remainingCash), 25)
  const otherRider = await prisma.rider.create({ data: { name: 'Other rider', phone: '0000000001', storeId, active: true, approvalStatus: 'approved' } })
  createdRiderIds.push(otherRider.id)
  const otherOrder = await makeOrder('MULTI-OTHER-RIDER', { paymentLabel: 'Cash on Delivery', paymentStatus: 'unpaid', total: 50, rider: otherRider.id, collected: true })
  await createCodCashSubmission({ riderId: otherRider.id, storeId, orderNumbers: [otherOrder.number] })
  const otherSettlement = await createRiderDailySettlement({ riderId: otherRider.id, storeId })
  assert.notEqual(otherSettlement.id, sa.id)
})

test('settlement serializes with cash submission and reconciliation and reopens after new collection', async () => {
  const riderId = createdRiderIds[1]
  const riderToken = tokenFor(riderBUser, 'RIDER', storeId)
  const adminToken = tokenFor(adminUser, 'ADMIN')
  const order = await makeOrder('RACE1', { paymentLabel: 'Cash on Delivery', paymentStatus: 'unpaid', total: 100, rider: riderId })
  const delivered = await api('POST', `/rider/orders/${order.number}/deliver`, { token: riderToken, body: { collectedAmount: 100 } })
  assert.equal(delivered.status, 200)

  const [submission, firstSettlement, secondSettlement] = await Promise.all([
    api('POST', '/rider/cod/submissions', { token: riderToken, body: { orderNumbers: [order.number] } }),
    api('POST', '/rider/cod/settlements', { token: riderToken, body: {} }),
    api('POST', '/rider/cod/settlements', { token: riderToken, body: {} }),
  ])
  assert.equal(submission.status, 201)
  assert.ok([firstSettlement.status, secondSettlement.status].every((status) => [201, 409].includes(status)))
  assert.ok([firstSettlement, secondSettlement].filter((response) => response.status === 201).length <= 1)
  const settlement = firstSettlement.status === 201 ? firstSettlement : secondSettlement.status === 201 ? secondSettlement :
    await api('POST', '/rider/cod/settlements', { token: riderToken, body: {} })
  assert.equal(settlement.status, 201)
  const settlementId = (settlement.body?.settlement as { id: string }).id
  const submissionId = (submission.body?.submission as { id: string }).id
  const [reconciliation, approval] = await Promise.all([
    api('POST', `/admin/cod/submissions/${submissionId}/reconcile`, { token: adminToken, body: { verifiedAmount: 100 } }),
    api('POST', `/admin/cod/settlements/${settlementId}/review`, { token: adminToken, body: { action: 'approve' } }),
  ])
  assert.equal(reconciliation.status, 200)
  assert.ok([200, 409].includes(approval.status))
  if (approval.status === 409) {
    const retry = await api('POST', `/admin/cod/settlements/${settlementId}/review`, { token: adminToken, body: { action: 'approve' } })
    assert.equal(retry.status, 200)
  }

  const later = await makeOrder('RACE2', { paymentLabel: 'Cash on Delivery', paymentStatus: 'unpaid', total: 200, rider: riderId })
  const laterDelivery = await api('POST', `/rider/orders/${later.number}/deliver`, { token: riderToken, body: { collectedAmount: 200 } })
  assert.equal(laterDelivery.status, 200)
  const reopened = await prisma.codDailySettlement.findUniqueOrThrow({ where: { id: settlementId } })
  assert.equal(reopened.status, 'submitted')
  assert.equal(Number(reopened.remainingCash), 200)
  const laterSub = await api('POST', '/rider/cod/submissions', { token: riderToken, body: { orderNumbers: [later.number] } })
  assert.equal(laterSub.status, 201)
  const short = await api('POST', `/admin/cod/submissions/${(laterSub.body?.submission as { id: string }).id}/reconcile`, {
    token: adminToken, body: { verifiedAmount: 190 },
  })
  assert.equal(short.status, 200)
  const rejectedApproval = await api('POST', `/admin/cod/settlements/${settlementId}/review`, {
    token: adminToken, body: { action: 'approve' },
  })
  assert.equal(rejectedApproval.status, 409)
  assert.equal(rejectedApproval.body?.code, 'SETTLEMENT_RECONCILIATION_REQUIRED')
})
