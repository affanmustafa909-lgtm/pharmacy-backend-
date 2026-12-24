import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'

const app = createApp()
const suffix = `${Date.now().toString(36)}`

let server: http.Server
let baseUrl = ''
let customerToken = ''
let storeId = ''
let productId = ''
const createdUserIds: string[] = []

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
  const store = await prisma.store.findFirst({ where: { code: 'ALI' } })
  assert.ok(store)
  storeId = store.id
  const product = await prisma.product.findFirst({
    where: { storeId, stock: { gt: 0 }, onlineSale: true, published: true },
  })
  assert.ok(product)
  productId = product.id

  const passwordHash = await hashPassword('AddrGps!234')
  const user = await prisma.user.create({
    data: {
      email: `addr.gps.${suffix}@hera.care`,
      name: 'Addr GPS QA',
      role: 'CUSTOMER',
      passwordHash,
      emailVerifiedAt: new Date(),
    },
  })
  createdUserIds.push(user.id)
  customerToken = signToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role: 'CUSTOMER',
    storeId: null,
  })

  await new Promise<void>((resolve, reject) => {
    server = http.createServer(app)
    server.listen(0, () => {
      baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      resolve()
    })
    server.on('error', reject)
  })
})

after(async () => {
  await new Promise<void>((resolve) => server?.close(() => resolve()))
  if (createdUserIds.length) await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
})

test('checkout rejects Karachi city with Islamabad GPS pin', async () => {
  const res = await api('POST', '/orders/checkout', {
    token: customerToken,
    body: {
      deliveryType: 'express',
      paymentLabel: 'Cash on Delivery',
      paymentStatus: 'unpaid',
      idempotencyKey: `chk_mismatch_${suffix}`,
      items: [{ productId, quantity: 1 }],
      recipientName: 'Addr GPS QA',
      recipientPhone: '+923001234567',
      addressLine: 'Lane, Karachi',
      address: {
        city: 'Karachi',
        street: 'Lane',
        area: 'Local area',
        houseNo: '1',
        lat: 33.6844,
        lng: 73.0479,
        recipientName: 'Addr GPS QA',
        phone: '+923001234567',
      },
    },
  })
  assert.equal(res.status, 400)
  assert.equal(res.body?.code, 'ADDRESS_GPS_MISMATCH')
})