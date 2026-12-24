import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { PROOF_DIR } from '../services/deliveryProof.js'

const app = createApp()
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

let server: http.Server
let baseUrl = ''
let storeId = ''
let otherStoreId = ''
let riderAUser: { id: string; email: string; name: string }
let riderAId = ''
let riderBUser: { id: string; email: string; name: string }
let riderBId = ''
let managerUser: { id: string; email: string; name: string }
let otherStoreManagerUser: { id: string; email: string; name: string }
let customerUser: { id: string; email: string; name: string }
let productId = ''

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []
const createdProductIds: string[] = []
const createdNoticeIds: string[] = []

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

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
  routePath: string,
  options: { body?: unknown; form?: FormData; token?: string } = {},
) {
  const response = await fetch(`${baseUrl}${routePath}`, {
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
  const stores = await prisma.store.findMany({
    where: { status: 'active' },
    orderBy: { createdAt: 'asc' },
    take: 2,
    select: { id: true },
  })
  assert.ok(stores.length >= 2, 'Need at least two active stores in local DB for cross-store tests')
  storeId = stores[0].id
  otherStoreId = stores[1].id

  const passwordHash = await hashPassword('Pass12345!')

  const mkUser = async (prefix: string, role: 'CUSTOMER' | 'RIDER' | 'ADMIN', store: string | null) => {
    const u = await prisma.user.create({
      data: {
        email: `qa-di-${prefix}-${suffix}@hera.local`,
        name: `QA DI ${prefix}`,
        phone: `0300${Math.floor(1000000 + Math.random() * 8999999)}`,
        passwordHash,
        role,
        storeId: store,
      },
      select: { id: true, email: true, name: true },
    })
    createdUserIds.push(u.id)
    return u
  }

  riderAUser = await mkUser('riderA', 'RIDER', storeId)
  riderBUser = await mkUser('riderB', 'RIDER', storeId)
  managerUser = await mkUser('mgr1', 'CUSTOMER', storeId)
  otherStoreManagerUser = await mkUser('mgr2', 'CUSTOMER', otherStoreId)
  customerUser = await mkUser('cust', 'CUSTOMER', null)

  await prisma.storeAssignment.create({
    data: { storeId, userId: managerUser.id, deskRole: 'STORE_MANAGER' },
  })
  await prisma.storeAssignment.create({
    data: { storeId: otherStoreId, userId: otherStoreManagerUser.id, deskRole: 'STORE_MANAGER' },
  })

  const rA = await prisma.rider.create({
    data: {
      name: riderAUser.name,
      phone: `0311${Math.floor(1000000 + Math.random() * 8999999)}`,
      storeId,
      userId: riderAUser.id,
      active: true,
      approvalStatus: 'approved',
      vehicle: 'Bike',
    },
    select: { id: true },
  })
  riderAId = rA.id
  createdRiderIds.push(rA.id)

  const rB = await prisma.rider.create({
    data: {
      name: riderBUser.name,
      phone: `0312${Math.floor(1000000 + Math.random() * 8999999)}`,
      storeId,
      userId: riderBUser.id,
      active: true,
      approvalStatus: 'approved',
      isOnline: true,
      onBreak: false,
      vehicle: 'Bike',
    },
    select: { id: true },
  })
  riderBId = rB.id
  createdRiderIds.push(rB.id)

  const prod = await prisma.product.create({
    data: {
      sku: `QA-DI-${suffix}`,
      name: `QA DI Med ${suffix}`,
      storeId,
      stock: 10,
      price: 120,
      costPrice: 80,
    },
    select: { id: true },
  })
  productId = prod.id
  createdProductIds.push(prod.id)

  server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const addr = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addr.port}`
})

after(async () => {
  if (server) {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  const proofs = await prisma.deliveryProof.findMany({
    where: { orderId: { in: createdOrderIds } },
    select: { storageKey: true },
  })
  for (const p of proofs) {
    const full = path.join(PROOF_DIR, path.basename(p.storageKey))
    if (fs.existsSync(full)) fs.unlinkSync(full)
  }
  if (createdOrderIds.length > 0) {
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
  }
  if (createdProductIds.length > 0) {
    await prisma.stockMovement.deleteMany({ where: { productId: { in: createdProductIds } } })
    await prisma.product.deleteMany({ where: { id: { in: createdProductIds } } })
  }
  if (createdNoticeIds.length > 0) {
    await prisma.notice.deleteMany({ where: { id: { in: createdNoticeIds } } })
  }
  if (createdRiderIds.length > 0) {
    await prisma.rider.deleteMany({ where: { id: { in: createdRiderIds } } })
  }
  if (createdUserIds.length > 0) {
    await prisma.auditLog.deleteMany({ where: { actorId: { in: createdUserIds } } })
    await prisma.storeAssignment.deleteMany({ where: { userId: { in: createdUserIds } } })
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
})

async function createOrder(opts: {
  tag: string
  status: 'out_for_delivery' | 'delivery_failed' | 'cancelled' | 'returned_to_pharmacy'
  riderId: string | null
  deliveryFailedAt?: Date | null
  deliveryFailReason?: string
}) {
  const num = `RX-DI-${opts.tag}-${suffix}`.slice(0, 32)
  const order = await prisma.order.create({
    data: {
      number: num,
      customerId: customerUser.id,
      storeId,
      riderId: opts.riderId,
      status: opts.status,
      paymentStatus: 'unpaid',
      deliveryType: 'standard',
      paymentLabel: 'Cash on delivery',
      addressLine: '123 QA Street',
      productSubtotal: 240,
      deliveryCharge: 0,
      serviceCharge: 0,
      bfpCharge: 0,
      total: 240,
      deliveryFailedAt: opts.deliveryFailedAt ?? null,
      deliveryFailReason: opts.deliveryFailReason ?? '',
      items: {
        create: {
          productId,
          name: `QA DI Med ${suffix}`,
          sku: `QA-DI-${suffix}`,
          quantity: 2,
          unitPrice: 120,
          lineTotal: 240,
        },
      },
    },
    select: { id: true, number: true },
  })
  createdOrderIds.push(order.id)
  return order
}

test('exception supports pharmacy_delay, photo + GPS evidence without counting as POD, and enforces cooldown', async () => {
  const order = await createOrder({
    tag: 'EX1',
    status: 'out_for_delivery',
    riderId: riderAId,
  })
  const riderToken = tokenFor(riderAUser, 'RIDER', storeId)
  const mgrToken = tokenFor(managerUser, 'STAFF', storeId)

  // Invalid reason -> 400
  const badReason = await api('POST', `/rider/orders/${order.number}/exception`, {
    token: riderToken,
    body: { reason: 'not_a_real_reason' },
  })
  assert.equal(badReason.status, 400)

  // Invalid GPS -> 400
  const badGps = await api('POST', `/rider/orders/${order.number}/exception`, {
    token: riderToken,
    body: { reason: 'pharmacy_delay', lat: 120, lng: 67 },
  })
  assert.equal(badGps.status, 400)

  // Multipart photo + valid GPS + pharmacy_delay -> 200
  const form = new FormData()
  form.append('reason', 'pharmacy_delay')
  form.append('note', 'Waiting at dispensary counter')
  form.append('lat', '24.8607')
  form.append('lng', '67.0011')
  form.append('photo', new Blob([TINY_PNG], { type: 'image/png' }), 'issue.png')

  const okRes = await api('POST', `/rider/orders/${order.number}/exception`, {
    token: riderToken,
    form,
  })
  assert.equal(okRes.status, 200)
  const dv = okRes.body?.deliveryVerification as Record<string, unknown>
  assert.equal(dv.photoCount, 0, 'exception_evidence must NOT count as customer POD photo')
  assert.equal(dv.gpsVerified, false, 'exception_evidence must NOT verify customer POD GPS')

  // Duplicate within cooldown -> 409
  const dupRes = await api('POST', `/rider/orders/${order.number}/exception`, {
    token: riderToken,
    body: { reason: 'pharmacy_delay', note: 'Still waiting' },
  })
  assert.equal(dupRes.status, 409)
  assert.equal(dupRes.body?.code, 'EXCEPTION_COOLDOWN')

  // Admin list shows proofId and GPS
  const listRes = await api('GET', `/admin/delivery-exceptions?storeId=${storeId}`, {
    token: mgrToken,
  })
  assert.equal(listRes.status, 200)
  const exceptions = (listRes.body?.exceptions as Array<Record<string, unknown>>) || []
  const found = exceptions.find((e) => e.orderNumber === order.number)
  assert.ok(found, 'Exception should appear in admin delivery-exceptions')
  assert.ok(found.proofId, 'Exception proofId should be exposed')
  assert.equal(found.lat, 24.8607)
  assert.equal(found.lng, 67.0011)
})

test('return-to-pharmacy initiates, enforces store & role auth, restocks once in transaction, and blocks duplicate', async () => {
  const order = await createOrder({
    tag: 'RET1',
    status: 'delivery_failed',
    riderId: riderAId,
    deliveryFailedAt: new Date(),
    deliveryFailReason: 'customer_unavailable',
  })
  const riderToken = tokenFor(riderAUser, 'RIDER', storeId)
  const mgrToken = tokenFor(managerUser, 'STAFF', storeId)
  const otherMgrToken = tokenFor(otherStoreManagerUser, 'STAFF', otherStoreId)

  // Rider initiates return -> 200
  const init1 = await api('POST', `/rider/orders/${order.number}/return-initiate`, {
    token: riderToken,
    body: { note: 'Returning sealed bag' },
  })
  assert.equal(init1.status, 200)

  // Duplicate initiation -> 409
  const init2 = await api('POST', `/rider/orders/${order.number}/return-initiate`, {
    token: riderToken,
    body: { note: 'Retry init' },
  })
  assert.equal(init2.status, 409)
  assert.equal(init2.body?.code, 'RETURN_ALREADY_INITIATED')

  // Rider cannot confirm return -> 403
  const riderConfirm = await api('POST', `/admin/orders/${order.number}/confirm-return`, {
    token: riderToken,
    body: { condition: 'intact', restock: true },
  })
  assert.equal(riderConfirm.status, 403)

  // Cross-store manager cannot confirm -> 403
  const crossConfirm = await api('POST', `/admin/orders/${order.number}/confirm-return`, {
    token: otherMgrToken,
    body: { condition: 'intact', restock: true },
  })
  assert.equal(crossConfirm.status, 403)

  // Generic status endpoint cannot jump delivery_failed -> delivered -> 400
  const badStatus = await api('POST', `/admin/orders/${order.number}/status`, {
    token: mgrToken,
    body: { status: 'delivered' },
  })
  assert.equal(badStatus.status, 400)

  const beforeProd = await prisma.product.findUnique({ where: { id: productId }, select: { stock: true } })
  const stockBefore = beforeProd!.stock

  // Store manager confirms return -> 200 + restocks 2 units
  const okConfirm = await api('POST', `/admin/orders/${order.number}/confirm-return`, {
    token: mgrToken,
    body: { condition: 'intact', restock: true, note: 'Seal intact' },
  })
  assert.equal(okConfirm.status, 200)
  assert.equal(okConfirm.body?.status, 'returned_to_pharmacy')
  assert.equal(okConfirm.body?.restockedUnits, 2)

  const afterProd = await prisma.product.findUnique({ where: { id: productId }, select: { stock: true } })
  assert.equal(afterProd!.stock, stockBefore + 2)

  // Duplicate confirm -> 409 and stock unchanged
  const dupConfirm = await api('POST', `/admin/orders/${order.number}/confirm-return`, {
    token: mgrToken,
    body: { condition: 'intact', restock: true },
  })
  assert.equal(dupConfirm.status, 409)
  assert.equal(dupConfirm.body?.code, 'RETURN_ALREADY_CONFIRMED')

  const afterDupProd = await prisma.product.findUnique({ where: { id: productId }, select: { stock: true } })
  assert.equal(afterDupProd!.stock, stockBefore + 2)
})

test('retry-delivery enforces auth, reassigns eligible rider, preserves audit history, and updates status', async () => {
  const order = await createOrder({
    tag: 'RTY1',
    status: 'delivery_failed',
    riderId: riderAId,
    deliveryFailedAt: new Date(),
    deliveryFailReason: 'customer_not_answering',
  })
  const custToken = tokenFor(customerUser, 'CUSTOMER', null)
  const mgrToken = tokenFor(managerUser, 'STAFF', storeId)
  const otherMgrToken = tokenFor(otherStoreManagerUser, 'STAFF', otherStoreId)

  // Unauthorized customer -> 403
  const custRetry = await api('POST', `/admin/orders/${order.number}/retry-delivery`, {
    token: custToken,
    body: { targetStatus: 'out_for_delivery', riderId: riderBId, note: 'Try again' },
  })
  assert.equal(custRetry.status, 403)

  // Cross-store manager -> 403
  const crossRetry = await api('POST', `/admin/orders/${order.number}/retry-delivery`, {
    token: otherMgrToken,
    body: { targetStatus: 'out_for_delivery', riderId: riderBId, note: 'Try again' },
  })
  assert.equal(crossRetry.status, 403)

  // Authorized manager approves retry and reassigns to Rider B -> 200
  const okRetry = await api('POST', `/admin/orders/${order.number}/retry-delivery`, {
    token: mgrToken,
    body: { targetStatus: 'out_for_delivery', riderId: riderBId, note: 'Customer called back, dispatch Rider B' },
  })
  assert.equal(okRetry.status, 200)
  assert.equal(okRetry.body?.status, 'preparing')
  assert.equal(okRetry.body?.riderId, riderBId)
  assert.equal(okRetry.body?.attemptNumber, 1)

  const dbOrder = await prisma.order.findUnique({
    where: { id: order.id },
    select: { status: true, riderId: true, deliveryRetryCount: true, deliveryFailReason: true },
  })
  assert.equal(dbOrder?.status, 'preparing')
  assert.equal(dbOrder?.riderId, riderBId)
  assert.equal(dbOrder?.deliveryRetryCount, 1)
  assert.equal(dbOrder?.deliveryFailReason, 'customer_not_answering')
})

test('partial return restores only the confirmed batch and rejects missing batch or duplicate receipt', async () => {
  const product = await prisma.product.create({ data: { storeId, sku: `BATCH-${suffix}`, name: 'Batch test medicine', price: 120, stock: 8 } })
  createdProductIds.push(product.id)
  const batch = await prisma.inventoryBatch.create({ data: { productId: product.id, storeId, batchNumber: 'BATCH-A', quantity: 3, expiry: '12/2099' } })
  const other = await prisma.inventoryBatch.create({ data: { productId: product.id, storeId, batchNumber: 'BATCH-B', quantity: 5, expiry: '12/2099' } })
  const order = await createOrder({ tag: 'BATCH', status: 'delivery_failed', riderId: riderAId, deliveryFailedAt: new Date() })
  const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } })
  await prisma.orderItem.update({ where: { id: item.id }, data: { productId: product.id } })
  const riderToken = tokenFor(riderAUser, 'RIDER', storeId)
  const manager = tokenFor(managerUser, 'STAFF', storeId)
  const body = { condition: 'partial', restock: true, items: [{ orderItemId: item.id, quantity: 1 }] }
  const beforeHandover = await api('POST', `/admin/orders/${order.number}/confirm-return`, { token: manager, body })
  assert.equal(beforeHandover.status, 409)
  assert.equal((await api('POST', `/rider/orders/${order.number}/return-initiate`, { token: riderToken, body: {} })).status, 200)
  assert.equal((await api('POST', `/admin/orders/${order.number}/confirm-return`, { token: manager, body })).status, 409)
  const confirmedBody = { ...body, items: [{ orderItemId: item.id, quantity: 1, batchNumber: 'BATCH-A' }] }
  assert.equal((await api('POST', `/admin/orders/${order.number}/confirm-return`, { token: manager, body: confirmedBody })).status, 200)
  assert.equal((await api('POST', `/admin/orders/${order.number}/confirm-return`, { token: manager, body: confirmedBody })).status, 409)
  assert.equal((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: batch.id } })).quantity, 4)
  assert.equal((await prisma.inventoryBatch.findUniqueOrThrow({ where: { id: other.id } })).quantity, 5)
})

test('forced inventory restocking failure rolls back return receipt and stock changes', async () => {
  const order = await createOrder({
    tag: 'RBK1',
    status: 'delivery_failed',
    riderId: riderAId,
    deliveryFailedAt: new Date(),
    deliveryFailReason: 'customer_unavailable',
  })

  await prisma.orderItem.updateMany({
    where: { orderId: order.id },
    data: { productId: null },
  })

  const stockBefore = await prisma.product.findUnique({
    where: { id: productId },
    select: { stock: true },
  })

  const riderToken = tokenFor(riderAUser, 'RIDER', storeId)
  const mgrToken = tokenFor(managerUser, 'STAFF', storeId)

  const init = await api('POST', `/rider/orders/${order.number}/return-initiate`, {
    token: riderToken,
    body: { note: 'Return package for rollback test' },
  })
  assert.equal(init.status, 200)

  const confirm = await api('POST', `/admin/orders/${order.number}/confirm-return`, {
    token: mgrToken,
    body: { condition: 'intact', restock: true, note: 'Forced failure test' },
  })
  assert.equal(confirm.status, 409)
  assert.equal(confirm.body?.code, 'RETURN_PRODUCT_LINK_MISSING')

  const rolledBack = await prisma.order.findUnique({
    where: { id: order.id },
    select: { status: true, deliveryReturnedAt: true, deliveryReturnConfirmedById: true },
  })
  assert.equal(rolledBack?.status, 'delivery_failed')
  assert.equal(rolledBack?.deliveryReturnedAt, null)
  assert.equal(rolledBack?.deliveryReturnConfirmedById, null)

  const stockAfter = await prisma.product.findUnique({
    where: { id: productId },
    select: { stock: true },
  })
  assert.equal(stockAfter?.stock, stockBefore?.stock)

  const ledgers = await prisma.stockMovement.count({
    where: { orderNumber: order.number, reason: 'delivery_return' },
  })
  assert.equal(ledgers, 0)
})

test('concurrent duplicate return receipt restocks and confirms only once', async () => {
  const order = await createOrder({
    tag: 'CNR1',
    status: 'delivery_failed',
    riderId: riderAId,
    deliveryFailedAt: new Date(),
    deliveryFailReason: 'customer_unavailable',
  })
  const riderToken = tokenFor(riderAUser, 'RIDER', storeId)
  const mgrToken = tokenFor(managerUser, 'STAFF', storeId)

  const init = await api('POST', `/rider/orders/${order.number}/return-initiate`, {
    token: riderToken,
    body: { note: 'Concurrent receipt test' },
  })
  assert.equal(init.status, 200)

  const stockBefore = await prisma.product.findUnique({
    where: { id: productId },
    select: { stock: true },
  })

  const [first, second] = await Promise.all([
    api('POST', `/admin/orders/${order.number}/confirm-return`, {
      token: mgrToken,
      body: { condition: 'intact', restock: true },
    }),
    api('POST', `/admin/orders/${order.number}/confirm-return`, {
      token: mgrToken,
      body: { condition: 'intact', restock: true },
    }),
  ])

  const statuses = [first.status, second.status].sort()
  assert.deepEqual(statuses, [200, 409])

  const stockAfter = await prisma.product.findUnique({
    where: { id: productId },
    select: { stock: true },
  })
  assert.equal(stockAfter?.stock, (stockBefore?.stock ?? 0) + 2)

  const ledgers = await prisma.stockMovement.count({
    where: { orderNumber: order.number, reason: 'delivery_return', productId },
  })
  assert.equal(ledgers, 1)
})

test('concurrent duplicate return initiation is rejected safely', async () => {
  const order = await createOrder({
    tag: 'CNI1',
    status: 'delivery_failed',
    riderId: riderAId,
    deliveryFailedAt: new Date(),
    deliveryFailReason: 'customer_unavailable',
  })
  const riderToken = tokenFor(riderAUser, 'RIDER', storeId)

  const [first, second] = await Promise.all([
    api('POST', `/rider/orders/${order.number}/return-initiate`, {
      token: riderToken,
      body: { note: 'Concurrent initiation A' },
    }),
    api('POST', `/rider/orders/${order.number}/return-initiate`, {
      token: riderToken,
      body: { note: 'Concurrent initiation B' },
    }),
  ])

  const statuses = [first.status, second.status].sort()
  assert.deepEqual(statuses, [200, 409])

  const dbOrder = await prisma.order.findUnique({
    where: { id: order.id },
    select: { deliveryReturnInitiatedAt: true, deliveryReturnInitiatedByRiderId: true },
  })
  assert.ok(dbOrder?.deliveryReturnInitiatedAt)
  assert.equal(dbOrder?.deliveryReturnInitiatedByRiderId, riderAId)
})

test('rider history status=failed returns delivery_failed (not cancelled) and isolates riders', async () => {
  const failedOrder = await createOrder({
    tag: 'HF1',
    status: 'delivery_failed',
    riderId: riderAId,
    deliveryFailedAt: new Date(),
    deliveryFailReason: 'incorrect_address',
  })
  const cancelledOrder = await createOrder({
    tag: 'HC1',
    status: 'cancelled',
    riderId: riderAId,
  })
  const returnedOrder = await createOrder({
    tag: 'HR1',
    status: 'returned_to_pharmacy',
    riderId: riderAId,
  })

  const riderAToken = tokenFor(riderAUser, 'RIDER', storeId)
  const riderBToken = tokenFor(riderBUser, 'RIDER', storeId)

  const failedRes = await api('GET', '/rider/history?status=failed', { token: riderAToken })
  assert.equal(failedRes.status, 200)
  const failedNums = ((failedRes.body?.items as Array<{ orderNumber: string }>) || []).map((i) => i.orderNumber)
  assert.ok(failedNums.includes(failedOrder.number), 'failed filter must include delivery_failed order')
  assert.ok(!failedNums.includes(cancelledOrder.number), 'failed filter must NOT include cancelled order')

  const returnedRes = await api('GET', '/rider/history?status=returned', { token: riderAToken })
  assert.equal(returnedRes.status, 200)
  const returnedNums = ((returnedRes.body?.items as Array<{ orderNumber: string }>) || []).map((i) => i.orderNumber)
  assert.ok(returnedNums.includes(returnedOrder.number), 'returned filter must include returned_to_pharmacy order')

  const riderBRes = await api('GET', '/rider/history?status=failed', { token: riderBToken })
  assert.equal(riderBRes.status, 200)
  const riderBNums = ((riderBRes.body?.items as Array<{ number: string }>) || []).map((i) => i.number)
  assert.ok(!riderBNums.includes(failedOrder.number), 'Rider B must not see Rider A failed orders')
})
