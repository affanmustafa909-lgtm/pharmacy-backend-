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
process.env.ENFORCE_OUT_OF_CITY = '0'

const app = createApp()
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

let server: http.Server
let baseUrl = ''
let storeId = ''
let productId = ''
let customer: { id: string; email: string; name: string }
let addressId = ''
let previousWeeklyHours: unknown = null
const createdUserIds: string[] = []
const createdAddressIds: string[] = []
const createdOrderNumbers: string[] = []
const createdPaymentIds: string[] = []

function customerToken() {
  return signToken({
    id: customer.id,
    email: customer.email,
    name: customer.name,
    role: 'CUSTOMER',
    storeId: null,
  })
}

async function api(method: string, path: string, body?: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${customerToken()}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await response.text()
  let payload: Record<string, any> | null = null
  try {
    payload = text ? JSON.parse(text) : null
  } catch {
    payload = { raw: text }
  }
  return { status: response.status, body: payload }
}

before(async () => {
  const store = await prisma.store.findFirst({
    where: { status: 'active', acceptingOrders: true },
    orderBy: { createdAt: 'asc' },
  })
  assert.ok(store, 'Need an active store')
  storeId = store.id
  previousWeeklyHours = store.weeklyHours
  // Isolate from wall-clock pharmacy hours so payment-path assertions stay deterministic.
  await prisma.store.update({
    where: { id: storeId },
    data: {
      isOpen: true,
      acceptingOrders: true,
      ...(store.mapLat == null || store.mapLng == null
        ? { mapLat: 33.6844, mapLng: 73.0479 }
        : {}),
      weeklyHours: {
        sun: { open: '00:00', close: '23:59' },
        mon: { open: '00:00', close: '23:59' },
        tue: { open: '00:00', close: '23:59' },
        wed: { open: '00:00', close: '23:59' },
        thu: { open: '00:00', close: '23:59' },
        fri: { open: '00:00', close: '23:59' },
        sat: { open: '00:00', close: '23:59' },
      },
    },
  })

  const product = await prisma.product.findFirst({
    where: { storeId, published: true, held: false, stock: { gt: 2 }, rxRequired: false },
    orderBy: { updatedAt: 'desc' },
  })
  assert.ok(product, 'Need a published in-stock non-RX product')
  productId = product.id

  const passwordHash = await hashPassword('CheckoutPay!234')
  customer = await prisma.user.create({
    data: {
      email: `checkout.pay.${suffix}@example.com`,
      name: 'Checkout Pay Customer',
      role: 'CUSTOMER',
      passwordHash,
      phone: '+15556001111',
      emailVerifiedAt: new Date(),
    },
  })
  createdUserIds.push(customer.id)

  const effectiveMapLat = store.mapLat ?? 33.6844
  const effectiveMapLng = store.mapLng ?? 73.0479
  const effectiveCity =
    store.mapLat == null || store.mapLng == null ? 'Islamabad' : store.city || 'Islamabad'

  const address = await prisma.customerAddress.create({
    data: {
      customerId: customer.id,
      label: 'Home',
      line: '100 Checkout Test Road',
      street: 'Checkout Test Road',
      city: effectiveCity,
      latitude: effectiveMapLat,
      longitude: effectiveMapLng,
      isDefault: true,
    },
  })
  addressId = address.id
  createdAddressIds.push(addressId)

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  })
  if (storeId) {
    await prisma.store.update({
      where: { id: storeId },
      data: { weeklyHours: previousWeeklyHours as object },
    }).catch(() => undefined)
  }
  if (createdOrderNumbers.length) {
    const orders = await prisma.order.findMany({
      where: { number: { in: createdOrderNumbers } },
      select: { id: true },
    })
    const orderIds = orders.map((row) => row.id)
    if (orderIds.length) {
      await prisma.orderActivity.deleteMany({ where: { orderId: { in: orderIds } } })
      await prisma.orderCharge.deleteMany({ where: { orderId: { in: orderIds } } }).catch(() => undefined)
      await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } })
      await prisma.order.deleteMany({ where: { id: { in: orderIds } } })
    }
  }
  if (createdPaymentIds.length) {
    await prisma.paymentTransaction.deleteMany({ where: { id: { in: createdPaymentIds } } })
  }
  if (createdAddressIds.length) {
    await prisma.customerAddress.deleteMany({ where: { id: { in: createdAddressIds } } })
  }
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
})

test('COD place order creates unpaid order', async () => {
  const quote = await api('POST', '/orders/quote', {
    storeId,
    deliveryType: 'express',
    addressId,
    items: [{ productId, quantity: 1 }],
  })
  assert.equal(quote.status, 200, quote.body?.message || 'quote failed')

  const placed = await api('POST', '/orders', {
    storeId,
    deliveryType: 'express',
    addressId,
    addressLine: '100 Checkout Test Road',
    paymentLabel: 'Cash on Delivery',
    paymentStatus: 'unpaid',
    items: [{ productId, quantity: 1 }],
  })
  assert.equal(placed.status, 201, placed.body?.message || 'COD place failed')
  assert.equal(placed.body?.paymentStatus, 'unpaid')
  assert.equal(placed.body?.paymentLabel, 'Cash on Delivery')
  createdOrderNumbers.push(String(placed.body?.id))
})

test('Debit Card without paymentTransactionId is rejected', async () => {
  const res = await api('POST', '/orders', {
    storeId,
    deliveryType: 'express',
    addressId,
    addressLine: '100 Checkout Test Road',
    paymentLabel: 'Debit Card',
    items: [{ productId, quantity: 1 }],
  })
  assert.equal(res.status, 400)
  assert.match(String(res.body?.message || ''), /card payment/i)
})

test('Debit Card simulate + claim places paid order', async () => {
  const quote = await api('POST', '/orders/quote', {
    storeId,
    deliveryType: 'express',
    addressId,
    items: [{ productId, quantity: 1 }],
  })
  assert.equal(quote.status, 200, quote.body?.message || 'quote failed')
  const amount = Number(quote.body?.total)

  const sim = await api('POST', '/payments/simulate', {
    amount,
    method: 'debit_card',
    cardholderName: 'Test Customer',
    cardNumber: '4111111111111111',
    expiry: '12/30',
    cvv: '123',
    idempotencyKey: `it-debit-${suffix}`,
  })
  assert.equal(sim.status, 200)
  assert.equal(sim.body?.status, 'succeeded')
  createdPaymentIds.push(String(sim.body?.id))

  const placed = await api('POST', '/orders', {
    storeId,
    deliveryType: 'express',
    addressId,
    addressLine: '100 Checkout Test Road',
    paymentLabel: 'Debit Card',
    paymentStatus: 'paid',
    paymentTransactionId: sim.body?.id,
    items: [{ productId, quantity: 1 }],
  })
  assert.equal(placed.status, 201, placed.body?.message || 'debit place failed')
  assert.equal(placed.body?.paymentStatus, 'paid')
  assert.ok(placed.body?.transactionId)
  createdOrderNumbers.push(String(placed.body?.id))
})

test('Debit Card accepts any valid Luhn card like a real authorize', async () => {
  const quote = await api('POST', '/orders/quote', {
    storeId,
    deliveryType: 'express',
    addressId,
    items: [{ productId, quantity: 1 }],
  })
  assert.equal(quote.status, 200, quote.body?.message || 'quote failed')

  const sim = await api('POST', '/payments/simulate', {
    amount: Number(quote.body?.total),
    method: 'debit_card',
    cardholderName: 'Ali Customer',
    cardNumber: '4242424242424242',
    expiry: '12/30',
    cvv: '123',
    idempotencyKey: `it-debit-luhn-${suffix}`,
  })
  assert.equal(sim.status, 200)
  assert.equal(sim.body?.status, 'succeeded')
  assert.equal(sim.body?.cardLast4, '4242')
  assert.equal(sim.body?.testMode, false)
  createdPaymentIds.push(String(sim.body?.id))
})

test('Credit Card declined simulate does not create order', async () => {
  const quote = await api('POST', '/orders/quote', {
    storeId,
    deliveryType: 'pickup',
    items: [{ productId, quantity: 1 }],
  })
  assert.equal(quote.status, 200, quote.body?.message || 'quote failed')

  const sim = await api('POST', '/payments/simulate', {
    amount: Number(quote.body?.total),
    method: 'credit_card',
    cardholderName: 'Test Customer',
    cardNumber: '4000000000000002',
    expiry: '12/30',
    cvv: '123',
    idempotencyKey: `it-credit-fail-${suffix}`,
  })
  assert.equal(sim.status, 200)
  assert.equal(sim.body?.status, 'failed')
  createdPaymentIds.push(String(sim.body?.id))

  const placed = await api('POST', '/orders', {
    storeId,
    deliveryType: 'pickup',
    paymentLabel: 'Credit Card',
    paymentStatus: 'paid',
    paymentTransactionId: sim.body?.id,
    items: [{ productId, quantity: 1 }],
  })
  assert.equal(placed.status, 409)
})
