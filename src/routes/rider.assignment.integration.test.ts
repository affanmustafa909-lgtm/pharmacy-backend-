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
let origCityCoords: { mapLat: number | null; mapLng: number | null } | null = null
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
  const city = await prisma.store.findFirst({ where: { code: 'CTY', status: 'active' } })
  assert.ok(city, 'City Pharmacy seed store required')
  cityStoreId = city.id
  if (city.mapLat == null || city.mapLng == null) {
    origCityCoords = { mapLat: city.mapLat, mapLng: city.mapLng }
    await prisma.store.update({
      where: { id: city.id },
      data: { mapLat: 24.8138, mapLng: 67.0225 },
    })
  }

  const alex = await prisma.rider.findFirst({
    where: {
      storeId: cityStoreId,
      active: true,
      approvalStatus: 'approved',
      user: { email: 'alex.rider@hera.care' },
    },
  })
  assert.ok(alex, 'Alex Rider seed required for City Pharmacy')
  alexRiderId = alex.id

  // Ensure Alex remains selectable for assignment (online, not on break, primary).
  if (!alex.isPrimary) {
    await prisma.rider.updateMany({
      where: { storeId: cityStoreId, isPrimary: true },
      data: { isPrimary: false },
    })
  }
  await prisma.rider.update({
    where: { id: alex.id },
    data: { isPrimary: true, isOnline: true, onBreak: false },
  })

  const assigned = await findAssignedRiderForStore(cityStoreId)
  assert.equal(assigned?.id, alexRiderId)

  // Offline riders must not receive new auto-assignments.
  // Temporarily take other available riders offline so fallback cannot pick them.
  const otherAvailable = await prisma.rider.findMany({
    where: {
      storeId: cityStoreId,
      id: { not: alex.id },
      active: true,
      approvalStatus: 'approved',
      isOnline: true,
      onBreak: false,
    },
    select: { id: true },
  })
  const otherAvailableIds = otherAvailable.map((item) => item.id)
  if (otherAvailableIds.length) {
    await prisma.rider.updateMany({
      where: { id: { in: otherAvailableIds } },
      data: { isOnline: false },
    })
  }
  await prisma.rider.update({ where: { id: alex.id }, data: { isOnline: false } })
  assert.equal(await findAssignedRiderForStore(cityStoreId), null)
  await prisma.rider.update({
    where: { id: alex.id },
    data: { isOnline: true, onBreak: false },
  })
  if (otherAvailableIds.length) {
    await prisma.rider.updateMany({
      where: { id: { in: otherAvailableIds } },
      data: { isOnline: true },
    })
  }

  customer = await prisma.user.create({
    data: {
      email: `assign.cust.${suffix}@example.com`,
      name: 'Assign Test Customer',
      role: 'CUSTOMER',
      passwordHash: await hashPassword('AssignCust!234'),
      phone: '+15550009999',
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
  if (createdUserIds.length) {
    await prisma.customerNotification.deleteMany({ where: { customerId: { in: createdUserIds } } })
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
  if (origCityCoords && cityStoreId) {
    await prisma.store.update({
      where: { id: cityStoreId },
      data: origCityCoords,
    })
  }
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

  const alexUser = await prisma.user.findUnique({ where: { email: 'alex.rider@hera.care' } })
  assert.ok(alexUser)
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

  const alexUser = await prisma.user.findUnique({ where: { email: 'alex.rider@hera.care' } })
  assert.ok(alexUser)
  const list = await api('GET', '/rider/orders', {
    token: tokenFor(alexUser, 'RIDER', cityStoreId),
  })
  assert.equal(list.status, 200)
  const orders = (list.body?.orders as Array<{ id: string }>) || []
  assert.equal(orders.some((item) => item.id === number), false)
})
