import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { averageStoreRating } from '../services/storeReviews.js'

const app = createApp()

let customerA: { id: string; email: string; name: string }
let customerB: { id: string; email: string; name: string }
let storeId: string
let previousStoreRating = 0
let baseUrl = ''
let server: http.Server
const createdOrderIds: string[] = []
const createdReviewIds: string[] = []
const createdCustomerIds: string[] = []

function authHeader(user: { id: string; email: string; name: string }) {
  const token = signToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role: 'CUSTOMER',
    storeId: null,
  })
  return { Authorization: `Bearer ${token}` }
}

async function api(
  method: string,
  path: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  const text = await response.text()
  const payload = text ? JSON.parse(text) : null
  return { status: response.status, body: payload }
}

async function createOrder(input: {
  customerId: string
  status: 'delivered' | 'collected' | 'placed' | 'cancelled'
  number: string
}) {
  const order = await prisma.order.create({
    data: {
      number: input.number,
      customerId: input.customerId,
      storeId,
      status: input.status,
      deliveryType: input.status === 'collected' ? 'pickup' : 'standard',
      paymentLabel: 'Test card',
      addressLine: 'Test address',
      productSubtotal: 10,
      deliveryCharge: 0,
      serviceCharge: 0,
      bfpCharge: 0,
      discount: 0,
      total: 10,
      items: {
        create: [
          {
            name: 'Test medicine',
            sku: 'TEST-REV-001',
            unitPrice: 10,
            quantity: 1,
            lineTotal: 10,
          },
        ],
      },
    },
  })
  createdOrderIds.push(order.id)
  return order
}

before(async () => {
  try {
    await prisma.$connect()
  } catch (error) {
    throw new Error(
      `Postgres is not reachable at localhost:5436. Start Docker Compose for pharmacy-backend- before running review integration tests. (${error instanceof Error ? error.message : String(error)})`,
    )
  }

  const customers = await prisma.user.findMany({
    where: { role: 'CUSTOMER' },
    select: { id: true, email: true, name: true },
    take: 2,
    orderBy: { createdAt: 'asc' },
  })
  assert.ok(customers.length >= 1, 'Need at least one CUSTOMER user in the database for integration tests')
  customerA = customers[0]!
  if (customers.length >= 2) {
    customerB = customers[1]!
  } else {
    // Temporary second customer for ownership/isolation cases only. Seed users are left untouched.
    const temp = await prisma.user.create({
      data: {
        email: `rev-test-customer-${Date.now()}@example.com`,
        name: 'Review Test Customer',
        role: 'CUSTOMER',
        passwordHash: await hashPassword(`RevTest!${Date.now()}`),
      },
      select: { id: true, email: true, name: true },
    })
    createdCustomerIds.push(temp.id)
    customerB = temp
  }

  const store = await prisma.store.findFirst({
    where: { status: 'active' },
    orderBy: { createdAt: 'asc' },
  })
  assert.ok(store, 'Need at least one store in the database')
  storeId = store.id
  previousStoreRating = store.rating

  server = http.createServer(app)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${address.port}`
})

after(async () => {
  try {
    if (createdReviewIds.length) {
      await prisma.storeReview.deleteMany({ where: { id: { in: createdReviewIds } } })
    }
    if (createdOrderIds.length) {
      await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } })
      await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
    }
    if (createdCustomerIds.length) {
      await prisma.user.deleteMany({ where: { id: { in: createdCustomerIds } } })
    }
    if (storeId) {
      const remaining = await prisma.storeReview.findMany({
        where: { storeId },
        select: { rating: true },
      })
      await prisma.store.update({
        where: { id: storeId },
        data: {
          rating: remaining.length ? averageStoreRating(remaining.map((row) => row.rating)) : previousStoreRating,
        },
      })
    }
  } catch {
    // Cleanup is best-effort when the database is offline.
  }
  if (server) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }
  await prisma.$disconnect().catch(() => undefined)
})

test('POST /reviews/orders/:number accepts a valid completed-order review', async () => {
  const order = await createOrder({
    customerId: customerA.id,
    status: 'delivered',
    number: `REV-OK-${Date.now()}`,
  })

  const response = await api('POST', `/reviews/orders/${order.number}`, {
    headers: authHeader(customerA),
    body: { rating: 5, comment: 'Fast delivery and friendly staff.' },
  })

  assert.equal(response.status, 201)
  assert.equal(response.body.review.rating, 5)
  assert.equal(response.body.review.comment, 'Fast delivery and friendly staff.')
  assert.equal(response.body.review.orderNumber, order.number)
  assert.equal(response.body.review.storeId, storeId)
  assert.equal(typeof response.body.storeRating, 'number')
  createdReviewIds.push(response.body.review.id)

  const store = await prisma.store.findUniqueOrThrow({ where: { id: storeId } })
  assert.equal(store.rating, response.body.storeRating)
})

test('POST rejects invalid rating values', async () => {
  const order = await createOrder({
    customerId: customerA.id,
    status: 'delivered',
    number: `REV-BAD-RATING-${Date.now()}`,
  })

  const response = await api('POST', `/reviews/orders/${order.number}`, {
    headers: authHeader(customerA),
    body: { rating: 6, comment: 'Too many stars' },
  })

  assert.equal(response.status, 400)
  assert.match(String(response.body.message), /rating/i)
})

test('POST rejects empty written review', async () => {
  const order = await createOrder({
    customerId: customerA.id,
    status: 'collected',
    number: `REV-EMPTY-${Date.now()}`,
  })

  const response = await api('POST', `/reviews/orders/${order.number}`, {
    headers: authHeader(customerA),
    body: { rating: 4, comment: '   ' },
  })

  assert.equal(response.status, 400)
  assert.match(String(response.body.message), /review/i)
})

test('POST rejects non-completed orders', async () => {
  const order = await createOrder({
    customerId: customerA.id,
    status: 'placed',
    number: `REV-OPEN-${Date.now()}`,
  })

  const response = await api('POST', `/reviews/orders/${order.number}`, {
    headers: authHeader(customerA),
    body: { rating: 4, comment: 'Still waiting for delivery' },
  })

  assert.equal(response.status, 400)
  assert.equal(response.body.code, 'ORDER_NOT_COMPLETED')
})

test('POST rejects another customer order', async () => {
  const order = await createOrder({
    customerId: customerA.id,
    status: 'delivered',
    number: `REV-OWNER-${Date.now()}`,
  })

  const response = await api('POST', `/reviews/orders/${order.number}`, {
    headers: authHeader(customerB),
    body: { rating: 3, comment: 'Not my order' },
  })

  assert.equal(response.status, 403)
})

test('POST rejects duplicate review for the same order', async () => {
  const order = await createOrder({
    customerId: customerA.id,
    status: 'delivered',
    number: `REV-DUP-${Date.now()}`,
  })

  const first = await api('POST', `/reviews/orders/${order.number}`, {
    headers: authHeader(customerA),
    body: { rating: 4, comment: 'First review' },
  })
  assert.equal(first.status, 201)
  createdReviewIds.push(first.body.review.id)

  const second = await api('POST', `/reviews/orders/${order.number}`, {
    headers: authHeader(customerA),
    body: { rating: 5, comment: 'Second review attempt' },
  })

  assert.equal(second.status, 409)
  assert.equal(second.body.code, 'REVIEW_EXISTS')
})

test('store rating becomes the average of its customer reviews', async () => {
  const suffix = Date.now()
  const firstOrder = await createOrder({
    customerId: customerA.id,
    status: 'delivered',
    number: `REV-AVG-A-${suffix}`,
  })
  const secondOrder = await createOrder({
    customerId: customerB.id,
    status: 'collected',
    number: `REV-AVG-B-${suffix}`,
  })

  const first = await api('POST', `/reviews/orders/${firstOrder.number}`, {
    headers: authHeader(customerA),
    body: { rating: 5, comment: 'Excellent service' },
  })
  assert.equal(first.status, 201)
  createdReviewIds.push(first.body.review.id)

  const second = await api('POST', `/reviews/orders/${secondOrder.number}`, {
    headers: authHeader(customerB),
    body: { rating: 3, comment: 'Okay pickup experience' },
  })
  assert.equal(second.status, 201)
  createdReviewIds.push(second.body.review.id)

  const storeReviews = await prisma.storeReview.findMany({
    where: { storeId },
    select: { rating: true },
  })
  const expected = averageStoreRating(storeReviews.map((row) => row.rating))
  const store = await prisma.store.findUniqueOrThrow({ where: { id: storeId } })
  assert.equal(store.rating, expected)
  assert.equal(second.body.storeRating, expected)
})

test('GET /reviews/mine returns only the authenticated customer reviews', async () => {
  const orderA = await createOrder({
    customerId: customerA.id,
    status: 'delivered',
    number: `REV-MINE-A-${Date.now()}`,
  })
  const orderB = await createOrder({
    customerId: customerB.id,
    status: 'delivered',
    number: `REV-MINE-B-${Date.now()}`,
  })

  const createdA = await api('POST', `/reviews/orders/${orderA.number}`, {
    headers: authHeader(customerA),
    body: { rating: 5, comment: 'Mine only A' },
  })
  assert.equal(createdA.status, 201)
  createdReviewIds.push(createdA.body.review.id)

  const createdB = await api('POST', `/reviews/orders/${orderB.number}`, {
    headers: authHeader(customerB),
    body: { rating: 2, comment: 'Mine only B' },
  })
  assert.equal(createdB.status, 201)
  createdReviewIds.push(createdB.body.review.id)

  const mine = await api('GET', '/reviews/mine', { headers: authHeader(customerA) })
  assert.equal(mine.status, 200)
  assert.ok(Array.isArray(mine.body.reviews))
  assert.ok(mine.body.reviews.some((row: { id: string }) => row.id === createdA.body.review.id))
  assert.ok(mine.body.reviews.every((row: { comment: string }) => row.comment !== 'Mine only B'))
})
