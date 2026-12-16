import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'

const app = createApp()
const stamp = Date.now()
let customer: { id: string; email: string; name: string }
let baseUrl = ''
let server: http.Server
const createdUserIds: string[] = []

function authHeader(user: { id: string; email: string; name: string }) {
  return {
    Authorization: `Bearer ${signToken({
      id: user.id,
      email: user.email,
      name: user.name,
      role: 'CUSTOMER',
      storeId: null,
    })}`,
  }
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
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

before(async () => {
  const passwordHash = await hashPassword('OfflineSync123!')
  customer = await prisma.user.create({
    data: {
      email: `offline-sync-${stamp}@hera.test`,
      name: 'Offline Sync Customer',
      passwordHash,
      role: 'CUSTOMER',
      preferredLanguage: 'en',
    },
  })
  createdUserIds.push(customer.id)
  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  await prisma.scanHistory.deleteMany({ where: { customerId: { in: createdUserIds } } })
  await prisma.customerNotification.deleteMany({ where: { customerId: { in: createdUserIds } } })
  await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
})

test('offline-index returns identity catalog without inventing OCR', async () => {
  const res = await api('GET', '/catalog/offline-index?limit=50')
  assert.equal(res.status, 200)
  assert.equal(res.body.offlineOcrAvailable, false)
  assert.match(String(res.body.offlineOcrNote), /OCR/i)
  assert.match(String(res.body.disclaimer), /never current|identity/i)
  assert.ok(Array.isArray(res.body.items))
})

test('scan-history sync is idempotent by clientId', async () => {
  const clientId = `offline_${stamp}_idempotent_1`
  const payload = {
    items: [
      {
        clientId,
        method: 'barcode',
        status: 'exact',
        barcode: '8901001001999',
        matchLabel: 'Offline cached identity',
        createdAt: new Date().toISOString(),
      },
    ],
  }
  const first = await api('POST', '/scan-history/sync', {
    headers: authHeader(customer),
    body: payload,
  })
  assert.equal(first.status, 200)
  assert.equal(first.body.synced, 1)
  assert.equal(first.body.results[0].created, true)

  const second = await api('POST', '/scan-history/sync', {
    headers: authHeader(customer),
    body: payload,
  })
  assert.equal(second.status, 200)
  assert.equal(second.body.results[0].created, false)
  assert.equal(second.body.results[0].id, first.body.results[0].id)

  const count = await prisma.scanHistory.count({
    where: { customerId: customer.id, clientId },
  })
  assert.equal(count, 1)
})

test('notification preferences gate scanner inbox writes', async () => {
  const pref = await api('PATCH', '/notifications/preferences', {
    headers: authHeader(customer),
    body: {
      preferredLanguage: 'ur',
      preferences: { scannerReviews: false, scannerAssistance: true },
    },
  })
  assert.equal(pref.status, 200)
  assert.equal(pref.body.preferredLanguage, 'ur')

  const { notifyCustomer } = await import('../services/notifications.js')
  const blocked = await notifyCustomer({
    customerId: customer.id,
    type: 'scanner_medicine_verified',
    title: 'Medicine review update',
    body: 'A scanned medicine was verified.',
  })
  assert.equal(blocked, null)

  const allowed = await notifyCustomer({
    customerId: customer.id,
    type: 'scanner_assistance_status',
    title: 'Pharmacist assistance update',
    body: 'Your scan assistance request is now resolved.',
  })
  assert.ok(allowed?.id)
})

test('customer A sync ownership cannot write for customer B token', async () => {
  const other = await prisma.user.create({
    data: {
      email: `offline-sync-b-${stamp}@hera.test`,
      name: 'Other',
      passwordHash: await hashPassword('OfflineSync123!'),
      role: 'CUSTOMER',
    },
  })
  createdUserIds.push(other.id)
  const clientId = `offline_${stamp}_owned_only`
  await api('POST', '/scan-history/sync', {
    headers: authHeader(customer),
    body: {
      items: [
        {
          clientId,
          method: 'barcode',
          status: 'unidentified',
          barcode: '111',
          matchLabel: 'A',
        },
      ],
    },
  })
  const row = await prisma.scanHistory.findFirst({ where: { clientId } })
  assert.equal(row?.customerId, customer.id)
  assert.notEqual(row?.customerId, other.id)
})
