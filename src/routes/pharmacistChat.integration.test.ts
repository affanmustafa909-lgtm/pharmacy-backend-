import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp } from '../app.js'
import { signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { hashPassword } from '../lib/auth.js'

let baseUrl = ''
let server: ReturnType<typeof createServer>
let customer: { id: string; email: string; name: string }
let otherCustomer: { id: string; email: string; name: string }
let staff: { id: string; email: string; name: string }
const createdUserIds: string[] = []
const createdThreadIds: string[] = []

function authHeader(user: { id: string; email: string; name: string }, role: 'CUSTOMER' | 'STAFF' | 'ADMIN') {
  return {
    Authorization: `Bearer ${signToken({
      id: user.id,
      email: user.email,
      name: user.name,
      role,
      storeId: null,
    })}`,
  }
}

async function api(method: string, path: string, init: { headers?: Record<string, string>; body?: unknown } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
    body: init.body == null ? undefined : JSON.stringify(init.body),
  })
  const text = await response.text()
  let body: unknown = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  return { status: response.status, body }
}

test.before(async () => {
  await prisma.$connect()
  const stamp = Date.now()
  customer = await prisma.user.create({
    data: {
      email: `mob06-customer-a-${stamp}@example.com`,
      name: 'MOB06 Customer A',
      role: 'CUSTOMER',
      passwordHash: await hashPassword(`Mob06!${stamp}`),
    },
    select: { id: true, email: true, name: true },
  })
  otherCustomer = await prisma.user.create({
    data: {
      email: `mob06-customer-b-${stamp}@example.com`,
      name: 'MOB06 Customer B',
      role: 'CUSTOMER',
      passwordHash: await hashPassword(`Mob06!${stamp}`),
    },
    select: { id: true, email: true, name: true },
  })
  staff = await prisma.user.create({
    data: {
      email: `mob06-staff-${stamp}@example.com`,
      name: 'MOB06 Pharmacist',
      role: 'STAFF',
      deskRole: 'PHARMACIST',
      passwordHash: await hashPassword(`Mob06!${stamp}`),
    },
    select: { id: true, email: true, name: true },
  })
  createdUserIds.push(customer.id, otherCustomer.id, staff.id)

  const app = createApp()
  server = createServer(app)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${address.port}`
})

test.after(async () => {
  const threads = await prisma.messageThread.findMany({
    where: { customerId: { in: createdUserIds } },
    select: { id: true },
  })
  const threadIds = [...createdThreadIds, ...threads.map((t) => t.id)]
  if (threadIds.length) {
    await prisma.message.deleteMany({ where: { threadId: { in: threadIds } } })
    await prisma.messageThread.deleteMany({ where: { id: { in: threadIds } } })
  }
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  })
  await prisma.$disconnect().catch(() => undefined)
})

test('CUSTOMER can open their thread and send a message', async () => {
  const mine = await api('GET', '/messages/mine', { headers: authHeader(customer, 'CUSTOMER') })
  assert.equal(mine.status, 200)
  const threadId = (mine.body as { thread: { id: string } }).thread.id
  createdThreadIds.push(threadId)

  const sent = await api('POST', '/messages/mine/messages', {
    headers: authHeader(customer, 'CUSTOMER'),
    body: { text: 'Hello pharmacist, I have a refill question.' },
  })
  assert.equal(sent.status, 201)
  assert.equal((sent.body as { message: { from: string; text: string } }).message.from, 'patient')

  const listed = await api('GET', '/messages/mine/messages', {
    headers: authHeader(customer, 'CUSTOMER'),
  })
  assert.equal(listed.status, 200)
  const messages = (listed.body as { messages: { text: string }[] }).messages
  assert.ok(messages.some((m) => m.text.includes('refill question')))
})

test('staff reply appears in the customer conversation', async () => {
  const mine = await api('GET', '/messages/mine', { headers: authHeader(customer, 'CUSTOMER') })
  const threadId = (mine.body as { thread: { id: string } }).thread.id

  const reply = await api('POST', `/admin/messages/${threadId}`, {
    headers: authHeader(staff, 'STAFF'),
    body: { text: 'Thanks — a pharmacist will review your refill shortly.' },
  })
  assert.equal(reply.status, 201)
  assert.equal((reply.body as { message: { from: string } }).message.from, 'staff')

  const listed = await api('GET', '/messages/mine/messages', {
    headers: authHeader(customer, 'CUSTOMER'),
  })
  const messages = (listed.body as { messages: { from: string; text: string }[] }).messages
  assert.ok(messages.some((m) => m.from === 'staff' && m.text.includes('pharmacist will review')))
})

test('customers cannot post to another customer thread via admin path without staff role', async () => {
  const mine = await api('GET', '/messages/mine', { headers: authHeader(customer, 'CUSTOMER') })
  const threadId = (mine.body as { thread: { id: string } }).thread.id
  const forbidden = await api('POST', `/admin/messages/${threadId}`, {
    headers: authHeader(otherCustomer, 'CUSTOMER'),
    body: { text: 'spoof' },
  })
  assert.equal(forbidden.status, 403)
})

test('CUSTOMER pharmacy chat creates store-scoped threads and isolates history', async () => {
  const storeA = await prisma.store.findFirst({ where: { status: 'active' }, orderBy: { name: 'asc' } })
  const storeB = await prisma.store.findFirst({
    where: { status: 'active', id: storeA ? { not: storeA.id } : undefined },
    orderBy: { name: 'desc' },
  })
  assert.ok(storeA, 'need at least one active store')
  assert.ok(storeB, 'need a second active store')

  const openA = await api('GET', `/messages/mine?storeId=${encodeURIComponent(storeA.id)}`, {
    headers: authHeader(customer, 'CUSTOMER'),
  })
  assert.equal(openA.status, 200)
  const threadA = (openA.body as { thread: { id: string; storeId: string | null } }).thread
  assert.equal(threadA.storeId, storeA.id)
  createdThreadIds.push(threadA.id)

  const reopenA = await api('GET', `/messages/mine?storeId=${encodeURIComponent(storeA.id)}`, {
    headers: authHeader(customer, 'CUSTOMER'),
  })
  assert.equal((reopenA.body as { thread: { id: string } }).thread.id, threadA.id)

  const sent = await api('POST', '/messages/mine/messages', {
    headers: authHeader(customer, 'CUSTOMER'),
    body: { text: 'Stock question for pharmacy A', storeId: storeA.id },
  })
  assert.equal(sent.status, 201)

  const openB = await api('GET', `/messages/mine?storeId=${encodeURIComponent(storeB.id)}`, {
    headers: authHeader(customer, 'CUSTOMER'),
  })
  assert.equal(openB.status, 200)
  const threadB = (openB.body as { thread: { id: string; storeId: string | null } }).thread
  assert.notEqual(threadB.id, threadA.id)
  createdThreadIds.push(threadB.id)

  const listB = await api('GET', `/messages/mine/messages?storeId=${encodeURIComponent(storeB.id)}`, {
    headers: authHeader(customer, 'CUSTOMER'),
  })
  const messagesB = (listB.body as { messages: { text: string }[] }).messages
  assert.equal(messagesB.some((m) => m.text.includes('pharmacy A')), false)

  const otherOpen = await api('GET', `/messages/mine?storeId=${encodeURIComponent(storeA.id)}`, {
    headers: authHeader(otherCustomer, 'CUSTOMER'),
  })
  assert.equal(otherOpen.status, 200)
  const otherThread = (otherOpen.body as { thread: { id: string; customerId: string } }).thread
  assert.equal(otherThread.customerId, otherCustomer.id)
  assert.notEqual(otherThread.id, threadA.id)
  createdThreadIds.push(otherThread.id)
})

test('AI chat uses local assistant without provider and redirects clinical questions', async () => {
  const previousProvider = process.env.AI_PROVIDER
  const previousOpenAi = process.env.OPENAI_API_KEY
  const previousAiKey = process.env.AI_API_KEY
  delete process.env.AI_PROVIDER
  delete process.env.OPENAI_API_KEY
  delete process.env.AI_API_KEY
  try {
    const clinical = await api('POST', '/ai/chat', {
      headers: authHeader(customer, 'CUSTOMER'),
      body: { message: 'What dosage should I take for fever?' },
    })
    assert.equal(clinical.status, 200)
    const clinicalBody = clinical.body as {
      available: boolean
      safety: { redirectedToPharmacist: boolean }
      reply: string
    }
    assert.equal(clinicalBody.safety.redirectedToPharmacist, true)
    assert.match(clinicalBody.reply, /pharmacist|doctor/i)

    const plain = await api('POST', '/ai/chat', {
      headers: authHeader(customer, 'CUSTOMER'),
      body: { message: 'Hello Hera' },
    })
    assert.equal(plain.status, 200)
    const plainBody = plain.body as { available: boolean; provider: string | null; reply: string }
    assert.equal(plainBody.available, true)
    assert.equal(plainBody.provider, 'local')
    assert.match(plainBody.reply, /catalog|order|pharmacist/i)
    assert.doesNotMatch(plainBody.reply, /not configured/i)
  } finally {
    if (previousProvider == null) delete process.env.AI_PROVIDER
    else process.env.AI_PROVIDER = previousProvider
    if (previousOpenAi == null) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previousOpenAi
    if (previousAiKey == null) delete process.env.AI_API_KEY
    else process.env.AI_API_KEY = previousAiKey
  }
})
