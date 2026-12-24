import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { dec } from '../services/money.js'

const app = createApp()
const suffix = `${Date.now().toString(36)}`

let server: http.Server
let baseUrl = ''
let storeId = ''
let riderId = ''
let riderToken = ''
const orderNumbers: string[] = []
const createdOrderIds: string[] = []
const createdUserIds: string[] = []
const createdRiderIds: string[] = []

async function api(method: string, path: string, options: { token?: string; body?: unknown } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  const text = await response.text()
  const payload = text ? JSON.parse(text) : null
  return { status: response.status, body: payload as Record<string, unknown> }
}

before(async () => {
  const store = await prisma.store.findFirst({ where: { code: 'ISB' } })
  assert.ok(store?.mapLat && store.mapLng, 'ISB store with coords required')
  storeId = store.id

  const passwordHash = await hashPassword('RouteMulti!234')
  const user = await prisma.user.create({
    data: {
      email: `route.multi.${suffix}@hera.care`,
      name: 'Route QA Rider',
      role: 'RIDER',
      passwordHash,
      emailVerifiedAt: new Date(),
    },
  })
  createdUserIds.push(user.id)
  const rider = await prisma.rider.create({
    data: {
      userId: user.id,
      storeId,
      name: 'Route QA Rider',
      phone: '+923009990002',
      vehicle: 'Bike',
      active: true,
      approvalStatus: 'approved',
      isOnline: true,
      lastLat: 33.6408,
      lastLng: 73.1651,
    },
  })
  riderId = rider.id
  createdRiderIds.push(rider.id)
  riderToken = signToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role: 'RIDER',
    storeId,
  })

  const customer = await prisma.user.findFirst({
    where: { role: 'CUSTOMER' },
    orderBy: { createdAt: 'asc' },
  })
  assert.ok(customer)

  const product = await prisma.product.findFirst({
    where: { storeId, stock: { gt: 0 }, onlineSale: true, published: true },
  })
  assert.ok(product)

  const stops = [
    { lat: 33.6844, lng: 73.0479, line: 'F-10 Markaz, Islamabad' },
    { lat: 33.7212, lng: 73.0522, line: 'F-8, Islamabad' },
  ]

  for (let i = 0; i < stops.length; i += 1) {
    const stop = stops[i]!
    const number = `RX-QA-${suffix}-${i + 1}`
    orderNumbers.push(number)
    const order = await prisma.order.create({
      data: {
        number,
        customerId: customer.id,
        storeId,
        riderId,
        status: 'out_for_delivery',
        paymentStatus: 'paid',
        channel: 'qa-route',
        deliveryType: 'express',
        paymentLabel: 'Paid',
        addressLine: stop.line,
        recipientName: 'QA Route',
        recipientPhone: '+923001112233',
        addressJson: {
          lat: stop.lat,
          lng: stop.lng,
          city: 'Islamabad',
          area: 'Islamabad',
          street: stop.line,
          houseNo: '1',
          line: stop.line,
          recipientName: 'QA Route',
          phone: '+923001112233',
        },
        deliveryDistanceKm: 5 + i,
        productSubtotal: dec(29),
        deliveryCharge: dec(2),
        serviceCharge: dec(0),
        bfpCharge: dec(0),
        discount: dec(0),
        total: dec(31 + i),
        items: {
          create: [
            {
              productId: product.id,
              name: product.name,
              sku: product.sku,
              unitPrice: dec(Number(product.price)),
              quantity: 1,
              lineTotal: dec(Number(product.price)),
            },
          ],
        },
      },
    })
    createdOrderIds.push(order.id)
  }
})

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()))
  if (createdOrderIds.length) {
    await prisma.orderItem.deleteMany({ where: { orderId: { in: createdOrderIds } } })
    await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
  }
  if (createdRiderIds.length) await prisma.rider.deleteMany({ where: { id: { in: createdRiderIds } } })
  if (createdUserIds.length) await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
})

test('multi-stop route optimize returns ordered stops and ETA legs', async () => {
  await new Promise<void>((resolve, reject) => {
    server = http.createServer(app)
    server.listen(0, () => {
      const port = (server.address() as AddressInfo).port
      baseUrl = `http://127.0.0.1:${port}`
      resolve()
    })
    server.on('error', reject)
  })

  const res = await api('POST', '/rider/route/optimize', {
    token: riderToken,
    body: { orderNumbers, originLat: 33.6408, originLng: 73.1651 },
  })
  assert.equal(res.status, 200)
  const route = res.body.route as Record<string, unknown>
  assert.ok(route)
  const ordered = route.orderedStopIds as string[]
  assert.equal(ordered.length, 2)
  assert.deepEqual(new Set(ordered), new Set(orderNumbers))
  assert.equal(route.trafficAware, false)
  const distanceKm = route.distanceKm as number
  const durationSec = route.durationSec as number
  assert.ok(distanceKm > 0 && distanceKm < 80, `distance ${distanceKm}`)
  assert.ok(durationSec > 0)
  const legs = route.legs as Array<{ distanceKm: number; durationSec: number }>
  assert.ok(legs.length >= 2, `expected origin→stop legs, got ${legs.length}`)
})