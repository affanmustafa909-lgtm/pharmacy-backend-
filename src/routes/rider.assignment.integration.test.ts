import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { findAssignedRiderForStore } from '../services/riders.js'

const app = createApp()
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

let server: http.Server
let baseUrl = ''

let cityStoreId = ''
let alexUser: { id: string; email: string; name: string }
let createdRiderId = ''
let alexRiderId = ''
let customer: { id: string; email: string; name: string }
let addressId = ''
let productId = ''

const createdUserIds: string[] = []
const createdOrderIds: string[] = []
const createdAddressIds: string[] = []
const createdProductIds: string[] = []

function tokenFor(
  user: { id: string; email: string; name: string },
  role: 'CUSTOMER' | 'RIDER',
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
  return { status: response.status, body: payload as Record<string, any> }
}

before(async () => {
  const city = await prisma.store.create({
    data: { code: `AS${suffix}`, name: 'Assignment Test Pharmacy', address: 'Test address',
      city: 'Karachi', country: 'PK', openUntil: '23:59', mapLat: 24.8138, mapLng: 67.0225 },
  })
  cityStoreId = city.id
  alexUser = await prisma.user.create({
    data: { email: `assign.rider.${suffix}@example.com`, name: 'Assignment Rider',
      role: 'RIDER', storeId: cityStoreId, passwordHash: await hashPassword('AssignRider!234') },
  })
  createdUserIds.push(alexUser.id)
  const alex = await prisma.rider.create({
    data: { userId: alexUser.id, storeId: cityStoreId, name: alexUser.name, phone: '+15550008888',
      vehicle: 'Bike', active: true, approvalStatus: 'approved', isPrimary: true, isOnline: true, onBreak: false },
  })
  alexRiderId = alex.id
  createdRiderId = alex.id

  const assigned = await findAssignedRiderForStore(cityStoreId)
  assert.equal(assigned?.id, alexRiderId)

  // An offline rider must not be selected, even when a network fallback exists.
  await prisma.rider.update({ where: { id: alex.id }, data: { isOnline: false } })
  assert.notEqual((await findAssignedRiderForStore(cityStoreId))?.id, alex.id)
  await prisma.rider.update({
    where: { id: alex.id },
    data: { isOnline: true, onBreak: false },
  })

  customer = await prisma.user.create({
    data: {
      email: `assign.cust.${suffix}@example.com`,
      name: 'Assign Test Customer',
      role: 'CUSTOMER',
      passwordHash: await hashPassword('AssignCust!234'),
      phone: '+15550009999',
      emailVerifiedAt: new Date(),
    },
  })
  createdUserIds.push(customer.id)

  const deliveryLat = city.mapLat ?? 24.8138
  const deliveryLng = city.mapLng ?? 67.0225
  const address = await prisma.customerAddress.create({
    data: {
      customerId: customer.id,
      label: 'Home',
      line: '245 Clifton Block 5, Karachi',
      street: 'Clifton Block 5',
      city: city.city || 'Karachi',
      country: city.country || 'PK',
      latitude: deliveryLat,
      longitude: deliveryLng,
      isDefault: true,
    },
  })
  addressId = address.id
  createdAddressIds.push(address.id)

  const product = await prisma.product.create({
    data: {
      storeId: cityStoreId,
      sku: `ASN-${suffix}`,
      name: `Assign Test Med ${suffix}`,
      brand: 'Hera',
      price: 12.5,
      stock: 20,
      unitLabel: 'box',
      category: 'otc',
      rxRequired: false,
      onlineSale: true,
      published: true,
      held: false,
    },
  })
  productId = product.id
  createdProductIds.push(product.id)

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
    await prisma.orderCharge.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.orderMessage.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.stockMovement.deleteMany({
      where: { productId: { in: createdProductIds } },
    })
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
  }
  if (createdAddressIds.length) {
    await prisma.customerAddress.deleteMany({ where: { id: { in: createdAddressIds } } })
  }
  if (createdProductIds.length) {
    await prisma.inventoryBatch.deleteMany({ where: { productId: { in: createdProductIds } } })
    await prisma.product.deleteMany({ where: { id: { in: createdProductIds } } })
  }
  if (createdRiderId) await prisma.rider.delete({ where: { id: createdRiderId } })
  if (createdUserIds.length) {
    await prisma.customerNotification.deleteMany({ where: { customerId: { in: createdUserIds } } })
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
  if (cityStoreId) await prisma.store.delete({ where: { id: cityStoreId } })
})

test('POST /orders express assigns City Pharmacy order to Alex', async () => {
  const token = tokenFor(customer, 'CUSTOMER')
  const placed = await api('POST', '/orders', {
    token,
    body: {
      storeId: cityStoreId,
      deliveryType: 'express',
      addressId,
      addressLine: '245 Clifton Block 5, Karachi',
      paymentLabel: 'Demo card (test)',
      items: [{ productId, quantity: 1 }],
    },
  })
  assert.equal(placed.status, 201, JSON.stringify(placed.body))
  assert.equal(placed.body?.rider?.id, alexRiderId)
  assert.equal(placed.body?.deliveryType, 'express')

  const number = String(placed.body.id)
  const order = await prisma.order.findUnique({ where: { number } })
  assert.ok(order)
  createdOrderIds.push(order.id)
  assert.equal(order.riderId, alexRiderId)
  assert.equal(order.storeId, cityStoreId)
  assert.equal(order.status, 'placed')

  const list = await api('GET', '/rider/orders', {
    token: tokenFor(alexUser, 'RIDER', cityStoreId),
  })
  assert.equal(list.status, 200)
  const orders = (list.body?.orders as Array<{ id: string }>) || []
  assert.ok(orders.some((item) => item.id === number))
})

test('POST /orders pickup is not assigned to any rider', async () => {
  const token = tokenFor(customer, 'CUSTOMER')
  const placed = await api('POST', '/orders', {
    token,
    body: {
      storeId: cityStoreId,
      deliveryType: 'pickup',
      addressLine: '',
      paymentLabel: 'Demo card (test)',
      items: [{ productId, quantity: 1 }],
    },
  })
  assert.equal(placed.status, 201, JSON.stringify(placed.body))
  assert.equal(placed.body?.rider, null)

  const number = String(placed.body.id)
  const order = await prisma.order.findUnique({ where: { number } })
  assert.ok(order)
  createdOrderIds.push(order.id)
  assert.equal(order.riderId, null)
  assert.equal(order.deliveryType, 'pickup')

  const list = await api('GET', '/rider/orders', {
    token: tokenFor(alexUser, 'RIDER', cityStoreId),
  })
  assert.equal(list.status, 200)
  const orders = (list.body?.orders as Array<{ id: string }>) || []
  assert.equal(orders.some((item) => item.id === number), false)
})
