import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { isCustomerListableStore } from '../domain/pakistanLocation.js'

const app = createApp()
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`

let server: http.Server
let baseUrl = ''
let adminUser: { id: string; email: string; name: string }
let customerUser: { id: string; email: string; name: string }
let storeId = ''
const createdUserIds: string[] = []

function tokenFor(user: { id: string; email: string; name: string }, role: 'ADMIN' | 'CUSTOMER') {
  return signToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role,
    storeId: null,
  })
}

async function api(
  method: string,
  path: string,
  options?: { token?: string; body?: unknown },
) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(options?.token ? { Authorization: `Bearer ${options.token}` } : {}),
      ...(options?.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options?.body ? JSON.stringify(options.body) : undefined,
  })
  const text = await response.text()
  let payload: Record<string, unknown> | null = null
  try {
    payload = text ? (JSON.parse(text) as Record<string, unknown>) : null
  } catch {
    payload = { raw: text }
  }
  return { status: response.status, body: payload }
}

before(async () => {
  const passwordHash = await hashPassword('StoreEdit!234')
  adminUser = await prisma.user.create({
    data: {
      email: `admin.storeedit.${suffix}@example.com`,
      name: 'Store Edit Admin',
      role: 'ADMIN',
      passwordHash,
    },
  })
  createdUserIds.push(adminUser.id)

  customerUser = await prisma.user.create({
    data: {
      email: `cust.storeedit.${suffix}@example.com`,
      name: 'Store Edit Customer',
      role: 'CUSTOMER',
      passwordHash,
    },
  })
  createdUserIds.push(customerUser.id)

  server = http.createServer(app)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${address.port}`

  const created = await api('POST', '/admin/pharmacies', {
    token: tokenFor(adminUser, 'ADMIN'),
    body: {
      code: `T${suffix.slice(0, 6)}`.slice(0, 12),
      name: 'Temp Edit Test Pharmacy',
      address: 'Location pending — set real Pakistan address in Admin',
      city: '',
      country: 'Pakistan',
      openUntil: '9:00 PM',
      phone: '',
      pharmacist: 'Temp Pharmacist',
      status: 'active',
      deliveryCities: [],
    },
  })
  assert.equal(created.status, 201)
  storeId = String((created.body as { id: string }).id)
  assert.ok(storeId)
})

after(async () => {
  if (storeId) {
    await prisma.storeDeliveryOption.deleteMany({ where: { storeId } }).catch(() => undefined)
    await prisma.chargeRule.deleteMany({ where: { storeId } }).catch(() => undefined)
    await prisma.storeAssignment.deleteMany({ where: { storeId } }).catch(() => undefined)
    await prisma.auditLog.deleteMany({ where: { storeId } }).catch(() => undefined)
    await prisma.store.delete({ where: { id: storeId } }).catch(() => undefined)
  }
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } }).catch(() => undefined)
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()))
  })
  await prisma.$disconnect()
})

test('unauthorized customer cannot PATCH pharmacy', async () => {
  const response = await api('PATCH', `/admin/pharmacies/${storeId}`, {
    token: tokenFor(customerUser, 'CUSTOMER'),
    body: { city: 'Karachi' },
  })
  assert.equal(response.status, 403)
})

test('unauthenticated PATCH is rejected', async () => {
  const response = await api('PATCH', `/admin/pharmacies/${storeId}`, {
    body: { city: 'Karachi' },
  })
  assert.ok(response.status === 401 || response.status === 403)
})

test('invalid foreign coordinates are rejected and leave store unchanged', async () => {
  const before = await prisma.store.findUniqueOrThrow({ where: { id: storeId } })
  const response = await api('PATCH', `/admin/pharmacies/${storeId}`, {
    token: tokenFor(adminUser, 'ADMIN'),
    body: {
      mapLat: 40.7549,
      mapLng: -73.974,
    },
  })
  assert.equal(response.status, 400)
  const after = await prisma.store.findUniqueOrThrow({ where: { id: storeId } })
  assert.equal(after.mapLat, before.mapLat)
  assert.equal(after.mapLng, before.mapLng)
  assert.equal(after.city, before.city)
  assert.equal(after.phone, before.phone)
})

test('one-sided coordinate patch is rejected', async () => {
  const response = await api('PATCH', `/admin/pharmacies/${storeId}`, {
    token: tokenFor(adminUser, 'ADMIN'),
    body: { mapLat: 24.8607 },
  })
  assert.equal(response.status, 400)
})

test('admin can update store fields; PK pin makes store customer-listable', async () => {
  const response = await api('PATCH', `/admin/pharmacies/${storeId}`, {
    token: tokenFor(adminUser, 'ADMIN'),
    body: {
      name: 'Temp Edit Test Pharmacy',
      address: 'Verified test address block for Admin edit flow',
      city: 'Karachi',
      country: 'Pakistan',
      phone: '+92 300 0000000',
      pharmacist: 'Temp Pharmacist',
      deliveryCities: ['Karachi'],
      mapLat: 24.9201,
      mapLng: 67.0701,
      isOpen: true,
      acceptingOrders: true,
      status: 'active',
      openUntil: '10:00 PM',
      weeklyHours: {
        mon: { open: '09:00', close: '22:00' },
        tue: { open: '09:00', close: '22:00' },
      },
    },
  })
  assert.equal(response.status, 204)

  const updated = await prisma.store.findUniqueOrThrow({ where: { id: storeId } })
  assert.equal(updated.city, 'Karachi')
  assert.equal(updated.country, 'Pakistan')
  assert.equal(updated.phone, '+92 300 0000000')
  assert.equal(updated.mapLat, 24.9201)
  assert.equal(updated.mapLng, 67.0701)
  assert.deepEqual(updated.deliveryCities, ['Karachi'])
  assert.equal(updated.openUntil, '10:00 PM')
  assert.equal(
    isCustomerListableStore({
      status: updated.status,
      address: updated.address,
      city: updated.city,
      country: updated.country,
      phone: updated.phone,
      mapLat: updated.mapLat,
      mapLng: updated.mapLng,
    }),
    true,
  )

  const catalog = await api('GET', '/catalog/stores')
  assert.equal(catalog.status, 200)
  const stores = (catalog.body as { stores: Array<{ id: string }> }).stores
  assert.ok(stores.some((store) => store.id === storeId))
})

test('clearing map pin removes store from customer listing without inventing data', async () => {
  const response = await api('PATCH', `/admin/pharmacies/${storeId}`, {
    token: tokenFor(adminUser, 'ADMIN'),
    body: {
      mapLat: null,
      mapLng: null,
    },
  })
  assert.equal(response.status, 204)

  const updated = await prisma.store.findUniqueOrThrow({ where: { id: storeId } })
  assert.equal(updated.mapLat, null)
  assert.equal(updated.mapLng, null)
  assert.equal(updated.city, 'Karachi')
  assert.equal(
    isCustomerListableStore({
      status: updated.status,
      address: updated.address,
      city: updated.city,
      country: updated.country,
      phone: updated.phone,
      mapLat: updated.mapLat,
      mapLng: updated.mapLng,
    }),
    false,
  )

  const catalog = await api('GET', '/catalog/stores')
  const stores = (catalog.body as { stores: Array<{ id: string }> }).stores
  assert.equal(stores.some((store) => store.id === storeId), false)
})
