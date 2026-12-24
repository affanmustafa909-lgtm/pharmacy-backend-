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
let otherStoreId = ''
let riderUser: { id: string; email: string; name: string }
let riderId = ''
let otherRiderUser: { id: string; email: string; name: string }
let customerUser: { id: string; email: string; name: string }
let productId = ''
let productSku = ''

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []
const createdProductIds: string[] = []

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
  const stores = await prisma.store.findMany({
    where: { status: 'active' },
    orderBy: { createdAt: 'asc' },
    take: 2,
  })
  assert.ok(stores.length >= 1, 'Need at least one active store in the local DB')
  storeId = stores[0].id
  otherStoreId = stores[1]?.id ?? stores[0].id

  const passwordHash = await hashPassword('TestRider!234')

  riderUser = await prisma.user.create({
    data: {
      email: `rider.p1.${suffix}@example.com`,
      name: 'Phase1 PV Rider',
      role: 'RIDER',
      phone: '+15550004211',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(riderUser.id)

  otherRiderUser = await prisma.user.create({
    data: {
      email: `rider2.p1.${suffix}@example.com`,
      name: 'Phase1 PV Rider 2',
      role: 'RIDER',
      phone: '+15550004212',
      passwordHash,
      storeId: otherStoreId,
    },
  })
  createdUserIds.push(otherRiderUser.id)

  const rider = await prisma.rider.create({
    data: {
      storeId,
      userId: riderUser.id,
      name: riderUser.name,
      phone: '+15550004211',
      vehicle: 'Bike',
      active: true,
      approvalStatus: 'approved',
      isOnline: true,
      onBreak: false,
    },
  })
  riderId = rider.id
  createdRiderIds.push(rider.id)

  const otherRider = await prisma.rider.create({
    data: {
      storeId: otherStoreId,
      userId: otherRiderUser.id,
      name: otherRiderUser.name,
      phone: '+15550004212',
      vehicle: 'Bike',
      active: true,
      approvalStatus: 'approved',
      isOnline: true,
      onBreak: false,
    },
  })
  createdRiderIds.push(otherRider.id)

  customerUser = await prisma.user.create({
    data: {
      email: `cust.p1.${suffix}@example.com`,
      name: 'Phase1 PV Customer',
      role: 'CUSTOMER',
      phone: '+15550004213',
      passwordHash,
      emailVerifiedAt: new Date(),
    },
  })
  createdUserIds.push(customerUser.id)

  productSku = `P1-SKU-${suffix}`
  const product = await prisma.product.create({
    data: {
      storeId,
      sku: productSku,
      barcode: `999${Date.now().toString().slice(-10)}`,
      name: 'Phase1 PV Med',
      price: 100,
      stock: 50,
      onlineSale: true,
      published: true,
    },
  })
  productId = product.id
  createdProductIds.push(product.id)

  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo
      baseUrl = `http://127.0.0.1:${addr.port}`
      resolve()
    })
  })
})

after(async () => {
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  if (createdOrderIds.length) {
    await prisma.pickupRejection.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => undefined)
    await prisma.deliveryProof.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => undefined)
    await prisma.orderActivity.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => undefined)
    await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } }).catch(() => undefined)
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } }).catch(() => undefined)
  }
  await prisma.notice.deleteMany({ where: { title: { contains: suffix } } }).catch(() => undefined)
  if (createdProductIds.length) {
    await prisma.product.deleteMany({ where: { id: { in: createdProductIds } } }).catch(() => undefined)
  }
  if (createdRiderIds.length) {
    await prisma.rider.deleteMany({ where: { id: { in: createdRiderIds } } }).catch(() => undefined)
  }
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => undefined)
  }
  await prisma.$disconnect()
})

async function makePreparingOrder(tag: string) {
  const number = `P1-${tag}-${suffix}`
  const order = await prisma.order.create({
    data: {
      number,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'preparing',
      deliveryType: 'express',
      paymentLabel: 'COD',
      addressLine: '12 Test Street, Karachi',
      productSubtotal: 200,
      deliveryCharge: 50,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 250,
      items: {
        create: [
          {
            productId,
            name: 'Phase1 PV Med',
            sku: productSku,
            unitPrice: 100,
            quantity: 2,
            lineTotal: 200,
          },
        ],
      },
    },
  })
  createdOrderIds.push(order.id)
  return order
}

test('validates package ID, quantity mismatch (missing & extra), and valid package pickup', async () => {
  const token = tokenFor(riderUser, 'RIDER', storeId)
  const order = await makePreparingOrder('VALID')
  const pkgId = `PKG-${order.number}`

  // Invalid package ID rejected
  const badPkg = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token,
    body: { code: order.number, packageId: 'PKG-WRONG-999', itemQuantities: [{ sku: productSku, actualQuantity: 2 }] },
  })
  assert.equal(badPkg.status, 400)
  assert.equal(badPkg.body?.code, 'PACKAGE_ID_MISMATCH')

  // Missing quantity rejected
  const shortQty = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token,
    body: {
      code: pkgId,
      packageId: pkgId,
      itemQuantities: [{ sku: productSku, actualQuantity: 1 }],
    },
  })
  assert.equal(shortQty.status, 400)
  assert.equal(shortQty.body?.code, 'PICKUP_QUANTITY_MISMATCH')

  // Extra item rejected
  const extraQty = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token,
    body: {
      code: pkgId,
      packageId: pkgId,
      itemQuantities: [
        { sku: productSku, actualQuantity: 2 },
        { sku: 'EXTRA-SKU', actualQuantity: 1 },
      ],
    },
  })
  assert.equal(extraQty.status, 400)
  assert.equal(extraQty.body?.code, 'PICKUP_QUANTITY_MISMATCH')

  // Valid package ID + exact quantities + intact condition succeeds
  const ok = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token,
    body: {
      code: pkgId,
      packageId: pkgId,
      itemQuantities: [{ sku: productSku, actualQuantity: 2 }],
      condition: 'intact',
    },
  })
  assert.equal(ok.status, 200)
  assert.equal(ok.body?.matched, 'package_id')

  // Duplicate verification with same code is idempotent; different code is 409 replay
  const dupSame = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token,
    body: { code: pkgId, itemQuantities: [{ sku: productSku, actualQuantity: 2 }] },
  })
  assert.equal(dupSame.status, 200)
  assert.equal(dupSame.body?.alreadyVerified, true)

  const dupDiff = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token,
    body: { code: productSku, itemQuantities: [{ sku: productSku, actualQuantity: 2 }] },
  })
  assert.equal(dupDiff.status, 409)
  assert.equal(dupDiff.body?.code, 'PICKUP_VERIFY_REPLAY')

  // Unauthorized customer & other rider blocked
  const custRes = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token: tokenFor(customerUser, 'CUSTOMER'),
    body: { code: pkgId },
  })
  assert.equal(custRes.status, 403)

  const otherRes = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token: tokenFor(otherRiderUser, 'RIDER', otherStoreId),
    body: { code: pkgId, itemQuantities: [{ sku: productSku, actualQuantity: 2 }] },
  })
  assert.equal(otherRes.status, 404)
})

test('damaged package requires pickup_damage photo evidence', async () => {
  const token = tokenFor(riderUser, 'RIDER', storeId)
  const order = await makePreparingOrder('DMG')
  const pkgId = `PKG-${order.number}`

  const noPhoto = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token,
    body: {
      code: pkgId,
      packageId: pkgId,
      itemQuantities: [{ sku: productSku, actualQuantity: 2 }],
      condition: 'damaged',
    },
  })
  assert.equal(noPhoto.status, 400)
  assert.equal(noPhoto.body?.code, 'PICKUP_DAMAGE_EVIDENCE_REQUIRED')

  // Upload pickup_damage photo via multipart
  const form = new FormData()
  form.append('kind', 'pickup_damage')
  form.append('photo', new Blob([Buffer.from([0xff, 0xd8, 0xff, 0xd9, 1, 2, 3, 4])], { type: 'image/jpeg' }), 'damage.jpg')
  const uploadRes = await fetch(`${baseUrl}/rider/orders/${order.number}/proof`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  })
  assert.equal(uploadRes.status, 201)

  const withPhoto = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token,
    body: {
      code: pkgId,
      packageId: pkgId,
      itemQuantities: [{ sku: productSku, actualQuantity: 2 }],
      condition: 'damaged',
    },
  })
  assert.equal(withPhoto.status, 200)
})

test('reject-pickup persists PickupRejection, creates Notice, and blocks delivery workflow', async () => {
  const token = tokenFor(riderUser, 'RIDER', storeId)
  const order = await makePreparingOrder('REJ')

  const rej = await api('POST', `/rider/orders/${order.number}/reject-pickup`, {
    token,
    body: {
      reason: 'Wrong medicine inside package',
      packageId: `PKG-${order.number}`,
      condition: 'damaged',
    },
  })
  assert.equal(rej.status, 201)

  // Duplicate rejection blocked
  const dupRej = await api('POST', `/rider/orders/${order.number}/reject-pickup`, {
    token,
    body: { reason: 'Second attempt' },
  })
  assert.equal(dupRej.status, 409)

  // Rejected package cannot be verified or picked up
  const verifyBlocked = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token,
    body: { code: order.number, itemQuantities: [{ sku: productSku, actualQuantity: 2 }] },
  })
  assert.equal(verifyBlocked.status, 409)
  assert.equal(verifyBlocked.body?.code, 'PICKUP_REJECTED')

  const pickupBlocked = await api('POST', `/rider/orders/${order.number}/pickup`, {
    token,
    body: {},
  })
  assert.equal(pickupBlocked.status, 409)
  assert.equal(pickupBlocked.body?.code, 'PICKUP_REJECTED')

  const persisted = await prisma.pickupRejection.findFirst({ where: { orderId: order.id } })
  assert.ok(persisted, 'PickupRejection row must be persisted')
  assert.equal(persisted?.reason, 'Wrong medicine inside package')

  const notice = await prisma.notice.findFirst({
    where: { title: `Pickup rejected · ${order.number}` },
  })
  assert.ok(notice, 'Admin/store Notice must be created')

  // 1. Admin API cannot advance rejected order to out_for_delivery or delivered
  const adminUser = await prisma.user.create({
    data: {
      email: `admin.p1.${suffix}@example.com`,
      name: 'Phase1 PV Admin',
      role: 'ADMIN',
      phone: '+15550004299',
      passwordHash: await hashPassword('TestAdmin!234'),
    },
  })
  createdUserIds.push(adminUser.id)
  const adminToken = tokenFor(adminUser, 'ADMIN')

  const adminOut = await api('POST', `/admin/orders/${order.number}/status`, {
    token: adminToken,
    body: { status: 'out_for_delivery' },
  })
  assert.equal(adminOut.status, 409)
  assert.equal(adminOut.body?.code, 'PICKUP_REJECTED')

  // 3. Unauthorized user cannot bypass or resolve via Admin status endpoint
  const custAdmin = await api('POST', `/admin/orders/${order.number}/status`, {
    token: tokenFor(customerUser, 'CUSTOMER'),
    body: { status: 'out_for_delivery' },
  })
  assert.equal(custAdmin.status, 403)

  // 4. Rejection history remains intact after blocked transitions
  const orderAfter = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
  assert.equal(orderAfter.status, 'preparing')
  assert.ok(orderAfter.pickupRejectedAt, 'pickupRejectedAt must remain set')
  const countRej = await prisma.pickupRejection.count({ where: { orderId: order.id } })
  assert.equal(countRej, 1)
})

test('non-rejected order follows normal pickup -> out_for_delivery lifecycle via Admin/Rider', async () => {
  const token = tokenFor(riderUser, 'RIDER', storeId)
  const order = await makePreparingOrder('NORMAL')
  const pkgId = `PKG-${order.number}`

  const verified = await api('POST', `/rider/orders/${order.number}/verify-pickup`, {
    token,
    body: {
      code: pkgId,
      packageId: pkgId,
      itemQuantities: [{ sku: productSku, actualQuantity: 2 }],
      condition: 'intact',
    },
  })
  assert.equal(verified.status, 200)

  const picked = await api('POST', `/rider/orders/${order.number}/pickup`, {
    token,
    body: {},
  })
  assert.equal(picked.status, 200)
  assert.equal(picked.body?.status, 'out_for_delivery')
})
