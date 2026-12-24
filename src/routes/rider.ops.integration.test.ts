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
let storeId = ''
let riderA: { id: string; userId: string; email: string }
let riderB: { id: string; userId: string; email: string }
let orderNumber = ''
let customerId = ''

function tokenFor(user: { id: string; email: string; name: string }) {
  return signToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role: 'RIDER',
    storeId: null,
  })
}

async function api(
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {},
) {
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
  return { status: response.status, body: payload }
}

before(async () => {
  assert.equal(process.env.HERA_DISPOSABLE_TEST_DB, 'confirmed')
  const store = await prisma.store.findFirst({ where: { status: 'active' }, orderBy: { createdAt: 'asc' } })
  assert.ok(store, 'Need an active store')
  storeId = store.id

  const passwordHash = await hashPassword('RiderOps!23456')
  const userA = await prisma.user.create({
    data: {
      email: `rider.ops.a.${suffix}@hera.care`,
      name: 'Ops Rider A',
      role: 'RIDER',
      passwordHash,
      phone: '+15550000001',
    },
  })
  const userB = await prisma.user.create({
    data: {
      email: `rider.ops.b.${suffix}@hera.care`,
      name: 'Ops Rider B',
      role: 'RIDER',
      passwordHash,
      phone: '+15550000002',
    },
  })
  const a = await prisma.rider.create({
    data: {
      userId: userA.id,
      storeId,
      name: 'Ops Rider A',
      phone: '+15550000001',
      vehicle: 'Bike',
      active: true,
      approvalStatus: 'approved',
      isOnline: false,
    },
  })
  const b = await prisma.rider.create({
    data: {
      userId: userB.id,
      storeId,
      name: 'Ops Rider B',
      phone: '+15550000002',
      vehicle: 'Bike',
      active: true,
      approvalStatus: 'approved',
    },
  })
  riderA = { id: a.id, userId: userA.id, email: userA.email }
  riderB = { id: b.id, userId: userB.id, email: userB.email }

  const customer = await prisma.user.create({ data: {
    email: `rider.ops.customer.${suffix}@example.com`, name: 'Ops Test Customer', role: 'CUSTOMER', passwordHash,
  } })
  customerId = customer.id
  orderNumber = `RX-OPS-${suffix}`
  await prisma.order.create({
    data: {
      number: orderNumber,
      customerId: customer.id,
      storeId,
      riderId: riderA.id,
      status: 'delivered',
      deliveryType: 'standard',
      paymentLabel: 'Cash on Delivery',
      addressLine: 'Ops test address',
      productSubtotal: 20,
      deliveryCharge: 5,
      serviceCharge: 0,
      bfpCharge: 0,
      total: 25,
      deliveredAt: new Date(),
      codExpectedAmount: 25,
      codCollectedAmount: 25,
      codCollectedAt: new Date(),
      items: {
        create: [{ name: 'Ops Med', sku: 'OPS-1', unitPrice: 20, quantity: 1, lineTotal: 20 }],
      },
    },
  })

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addr.port}`
})

after(async () => {
  if (!server) return
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  await prisma.order.deleteMany({ where: { number: orderNumber } }).catch(() => undefined)
  await prisma.riderDutyShift.deleteMany({ where: { riderId: { in: [riderA.id, riderB.id] } } }).catch(() => undefined)
  await prisma.rider.deleteMany({ where: { id: { in: [riderA.id, riderB.id] } } }).catch(() => undefined)
  await prisma.user.deleteMany({ where: { id: { in: [riderA.userId, riderB.userId] } } }).catch(() => undefined)
  if (customerId) await prisma.user.delete({ where: { id: customerId } })
})

test('rider dashboard and earnings use own delivered orders only', async () => {
  const tokenA = tokenFor({ id: riderA.userId, email: riderA.email, name: 'Ops Rider A' })
  const dash = await api('GET', '/rider/dashboard', { token: tokenA })
  assert.equal(dash.status, 200)
  assert.ok(dash.body.dashboard.lifetime.deliveredCount >= 1)
  assert.equal(dash.body.dashboard.payoutRulesConfigured, false)

  const earnings = await api('GET', '/rider/earnings?range=lifetime', { token: tokenA })
  assert.equal(earnings.status, 200)
  assert.ok(earnings.body.earnings.associatedDeliveryFees >= 5)
  assert.equal(earnings.body.earnings.netEarnings, null)
  assert.ok(earnings.body.earnings.codCollectedOnTrips >= 0)
})

test('rider B cannot read rider A order history ownership via dashboard isolation', async () => {
  const tokenB = tokenFor({ id: riderB.userId, email: riderB.email, name: 'Ops Rider B' })
  const history = await api('GET', '/rider/history?status=delivered', { token: tokenB })
  assert.equal(history.status, 200)
  assert.equal(
    (history.body.items || []).some((row: { orderNumber: string }) => row.orderNumber === orderNumber),
    false,
  )
})

test('availability toggle persists', async () => {
  const tokenA = tokenFor({ id: riderA.userId, email: riderA.email, name: 'Ops Rider A' })
  const withoutShift = await api('PATCH', '/rider/availability', { token: tokenA, body: { online: true } })
  assert.equal(withoutShift.status, 400)
  assert.match(String(withoutShift.body?.message || ''), /duty shift/i)

  const started = await api('POST', '/rider/shift/start', { token: tokenA, body: {} })
  assert.equal(started.status, 201, started.body?.message || 'shift start failed')

  const on = await api('PATCH', '/rider/availability', { token: tokenA, body: { online: true } })
  assert.equal(on.status, 200)
  assert.equal(on.body.online, true)
  let me = await api('GET', '/rider/me', { token: tokenA })
  assert.equal(me.body.rider.isOnline, true)

  const off = await api('PATCH', '/rider/availability', { token: tokenA, body: { online: false } })
  assert.equal(off.status, 200)
  assert.equal(off.body.online, false)
  me = await api('GET', '/rider/me', { token: tokenA })
  assert.equal(me.body.rider.isOnline, false)
})

test('profile update persists permitted fields', async () => {
  const tokenA = tokenFor({ id: riderA.userId, email: riderA.email, name: 'Ops Rider A' })
  const patch = await api('PATCH', '/rider/me', {
    token: tokenA,
    body: { address: '12 Ops Lane', vehicle: 'Scooter', emergencyContact: 'Ops Emergency' },
  })
  assert.equal(patch.status, 200)
  assert.equal(patch.body.rider.address, '12 Ops Lane')
  assert.equal(patch.body.rider.vehicle, 'Scooter')
  const me = await api('GET', '/rider/me', { token: tokenA })
  assert.equal(me.body.rider.emergencyContact, 'Ops Emergency')
})
