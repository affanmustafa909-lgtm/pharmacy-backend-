import assert from 'node:assert/strict'
import { deleteTestParcelHistory } from '../testSupport/parcelCleanup.js'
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
let riderUser: { id: string; email: string; name: string }
let riderId = ''
let otherRiderUser: { id: string; email: string; name: string }
let customerUser: { id: string; email: string; name: string }
let orderNumber = ''
let productSku = ''
let productBarcode = ''

const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const createdOrderIds: string[] = []
const createdProductIds: string[] = []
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
  const store = await prisma.store.findFirst({
    where: { status: 'active' },
    orderBy: { createdAt: 'asc' },
  })
  assert.ok(store, 'Need at least one active store in the local DB')
  storeId = store.id

  // Ensure store has map coords for rider detail exposure (do not invent if already set).
  if (store.mapLat == null || store.mapLng == null) {
    await prisma.store.update({
      where: { id: storeId },
      data: {
        mapLat: store.mapLat ?? 24.8607,
        mapLng: store.mapLng ?? 67.0011,
      },
    })
  }

  const passwordHash = await hashPassword('TestRider!234')

  riderUser = await prisma.user.create({
    data: {
      email: `rider.pv.${suffix}@example.com`,
      name: 'PV Rider',
      role: 'RIDER',
      phone: '+15550004111',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(riderUser.id)

  otherRiderUser = await prisma.user.create({
    data: {
      email: `rider2.pv.${suffix}@example.com`,
      name: 'PV Rider 2',
      role: 'RIDER',
      phone: '+15550004112',
      passwordHash,
      storeId,
    },
  })
  createdUserIds.push(otherRiderUser.id)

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
      name: 'PV Rider',
      phone: '+15550004111',
      vehicle: 'Bike',
      userId: riderUser.id,
      storeId,
      active: true,
      isPrimary: true,
      approvalStatus: 'approved',
      notes: 'pickup-verify-test',
    },
  })
  riderId = rider.id
  createdRiderIds.push(rider.id)

  const otherRider = await prisma.rider.create({
    data: {
      name: 'PV Rider 2',
      phone: '+15550004112',
      vehicle: 'Bike',
      userId: otherRiderUser.id,
      storeId,
      active: true,
      isPrimary: false,
      approvalStatus: 'approved',
      notes: 'pickup-verify-other',
    },
  })
  createdRiderIds.push(otherRider.id)

  customerUser = await prisma.user.create({
    data: {
      email: `cust.pv.${suffix}@example.com`,
      name: 'PV Customer',
      role: 'CUSTOMER',
      phone: '+15550004222',
      passwordHash: await hashPassword('TestCust!234'),
      emailVerifiedAt: new Date(),
    },
  })
  createdUserIds.push(customerUser.id)

  productSku = `PV-SKU-${suffix}`
  productBarcode = `6281${suffix.replace(/[^0-9a-z]/gi, '').slice(0, 9).padEnd(9, '0')}`
  const product = await prisma.product.create({
    data: {
      storeId,
      name: 'PV Panadol',
      brand: 'PV',
      sku: productSku,
      barcode: productBarcode,
      price: 100,
      stock: 20,
      published: true,
      onlineSale: true,
      rackLocation: 'Rack A / Shelf 2 / Bin 4',
    },
  })
  createdProductIds.push(product.id)

  orderNumber = `PV-ORD-${suffix}`
  const order = await prisma.order.create({
    data: {
      number: orderNumber,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'preparing',
      deliveryType: 'express',
      paymentLabel: 'COD',
      addressLine: '12 Test Street, Karachi',
      addressJson: { lat: 24.8615, lng: 67.0099, line: '12 Test Street, Karachi' },
      productSubtotal: 100,
      deliveryCharge: 50,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 150,
      items: {
        create: [
          {
            productId: product.id,
            name: product.name,
            sku: product.sku,
            unitPrice: 100,
            quantity: 1,
            lineTotal: 100,
          },
        ],
      },
    },
  })
  createdOrderIds.push(order.id)

  server = http.createServer(app)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addressInfo = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addressInfo.port}`
})

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  }).catch(() => undefined)

  if (createdOrderIds.length) {
    await prisma.orderActivity.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await deleteTestParcelHistory(createdOrderIds)
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
  }
  if (createdProductIds.length) {
    await prisma.product.deleteMany({ where: { id: { in: createdProductIds } } })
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
    await prisma.customerDeviceToken.deleteMany({ where: { customerId: { in: createdUserIds } } }).catch(() => undefined)
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
})

test('verify-pickup accepts order number for assigned rider and exposes rack + store coords', async () => {
  const token = tokenFor(riderUser, 'RIDER', storeId)
  const detail = await api('GET', `/rider/orders/${orderNumber}`, { token })
  assert.equal(detail.status, 200)
  assert.equal(typeof detail.body?.storeLatitude, 'number')
  assert.equal(typeof detail.body?.storeLongitude, 'number')
  const items = (detail.body?.items as Array<{ rackLocation?: string | null }>) || []
  assert.equal(items[0]?.rackLocation, 'Rack A / Shelf 2 / Bin 4')

  const verify = await api('POST', `/rider/orders/${orderNumber}/verify-pickup`, {
    token,
    body: { code: orderNumber, itemQuantities: [{ sku: productSku, actualQuantity: 1 }], condition: 'intact' },
  })
  assert.equal(verify.status, 200)
  assert.equal(verify.body?.ok, true)
  assert.equal(verify.body?.matched, 'order_number')
  assert.equal(verify.body?.alreadyVerified, false)
})

test('verify-pickup accepts medicine SKU/barcode and rejects unrelated codes + other riders', async () => {
  const token = tokenFor(riderUser, 'RIDER', storeId)

  const bad = await api('POST', `/rider/orders/${orderNumber}/verify-pickup`, {
    token,
    body: { code: 'UNRELATED-999', itemQuantities: [{ sku: productSku, actualQuantity: 1 }] },
  })
  // Already verified in previous test with order number — replay with different code must fail.
  assert.equal(bad.status, 409)

  // Fresh order for SKU/barcode + unauthorized rider checks.
  const secondNumber = `PV-ORD2-${suffix}`
  const second = await prisma.order.create({
    data: {
      number: secondNumber,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'preparing',
      deliveryType: 'express',
      paymentLabel: 'COD',
      addressLine: '12 Test Street, Karachi',
      productSubtotal: 100,
      deliveryCharge: 50,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 150,
      items: {
        create: [
          {
            productId: createdProductIds[0],
            name: 'PV Panadol',
            sku: productSku,
            unitPrice: 100,
            quantity: 1,
            lineTotal: 100,
          },
        ],
      },
    },
  })
  createdOrderIds.push(second.id)

  const skuOk = await api('POST', `/rider/orders/${secondNumber}/verify-pickup`, {
    token,
    body: { code: productSku, itemQuantities: [{ sku: productSku, actualQuantity: 1 }], condition: 'intact' },
  })
  assert.equal(skuOk.status, 200)
  assert.equal(skuOk.body?.matched, 'sku')

  const thirdNumber = `PV-ORD3-${suffix}`
  const third = await prisma.order.create({
    data: {
      number: thirdNumber,
      customerId: customerUser.id,
      storeId,
      riderId,
      status: 'preparing',
      deliveryType: 'express',
      paymentLabel: 'COD',
      addressLine: '12 Test Street, Karachi',
      productSubtotal: 100,
      deliveryCharge: 50,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 150,
      items: {
        create: [
          {
            productId: createdProductIds[0],
            name: 'PV Panadol',
            sku: productSku,
            unitPrice: 100,
            quantity: 1,
            lineTotal: 100,
          },
        ],
      },
    },
  })
  createdOrderIds.push(third.id)

  const barcodeOk = await api('POST', `/rider/orders/${thirdNumber}/verify-pickup`, {
    token,
    body: { code: productBarcode, itemQuantities: [{ sku: productSku, actualQuantity: 1 }], condition: 'intact' },
  })
  assert.equal(barcodeOk.status, 200)
  assert.equal(barcodeOk.body?.matched, 'barcode')

  const otherToken = tokenFor(otherRiderUser, 'RIDER', storeId)
  const forbidden = await api('POST', `/rider/orders/${thirdNumber}/verify-pickup`, {
    token: otherToken,
    body: { code: thirdNumber, itemQuantities: [{ sku: productSku, actualQuantity: 1 }] },
  })
  assert.equal(forbidden.status, 404)

  const idempotent = await api('POST', `/rider/orders/${thirdNumber}/verify-pickup`, {
    token,
    body: { code: productBarcode, itemQuantities: [{ sku: productSku, actualQuantity: 1 }], condition: 'intact' },
  })
  assert.equal(idempotent.status, 200)
  assert.equal(idempotent.body?.alreadyVerified, true)

  const customerToken = tokenFor(customerUser, 'CUSTOMER')
  const tracking = await api('GET', `/orders/${orderNumber}/tracking`, { token: customerToken })
  // First order may still be preparing; customer owns it.
  assert.equal(tracking.status, 200)
  const destination = tracking.body?.destination as { available?: boolean; latitude?: number | null }
  assert.equal(destination?.available, true)
  assert.equal(typeof destination?.latitude, 'number')
})

test('pickup requires prior verify-pickup', async () => {
  const token = tokenFor(riderUser, 'RIDER', storeId)
  const number = `PV-GATE-${suffix}`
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
      productSubtotal: 100,
      deliveryCharge: 50,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 150,
      items: {
        create: [
          {
            productId: createdProductIds[0],
            name: 'PV Panadol',
            sku: productSku,
            unitPrice: 100,
            quantity: 1,
            lineTotal: 100,
          },
        ],
      },
    },
  })
  createdOrderIds.push(order.id)

  const blocked = await api('POST', `/rider/orders/${number}/pickup`, { token, body: {} })
  assert.equal(blocked.status, 409)

  const verify = await api('POST', `/rider/orders/${number}/verify-pickup`, {
    token,
    body: { code: number, itemQuantities: [{ sku: productSku, actualQuantity: 1 }], condition: 'intact' },
  })
  assert.equal(verify.status, 200)

  const pickup = await api('POST', `/rider/orders/${number}/pickup`, { token, body: {} })
  assert.equal(pickup.status, 200)
  assert.equal(pickup.body?.status, 'out_for_delivery')
})
