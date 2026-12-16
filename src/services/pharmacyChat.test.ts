import assert from 'node:assert/strict'
import test from 'node:test'
import { hashPassword } from '../lib/auth.js'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import {
  getOrCreateCustomerThread,
  getOrCreateStoreThread,
  listCustomerMessages,
  sendCustomerMessage,
  sendStaffMessage,
} from './pharmacistChat.js'

const stamp = Date.now()
const createdUserIds: string[] = []
const createdStoreIds: string[] = []
const createdAssignmentIds: string[] = []

test.before(async () => {
  await prisma.$connect()
})

test.after(async () => {
  const threads = await prisma.messageThread.findMany({
    where: {
      OR: [
        { customerId: { in: createdUserIds } },
        { storeId: { in: createdStoreIds } },
      ],
    },
    select: { id: true },
  })
  const threadIds = threads.map((t) => t.id)
  if (threadIds.length) {
    await prisma.message.deleteMany({ where: { threadId: { in: threadIds } } })
    await prisma.messageThread.deleteMany({ where: { id: { in: threadIds } } })
  }
  if (createdAssignmentIds.length) {
    await prisma.storeAssignment.deleteMany({ where: { id: { in: createdAssignmentIds } } })
  }
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
  if (createdStoreIds.length) {
    await prisma.store.deleteMany({ where: { id: { in: createdStoreIds } } })
  }
  await prisma.$disconnect().catch(() => undefined)
})

test('pharmacy threads: same store reuses thread; different stores are separate', async () => {
  const customer = await prisma.user.create({
    data: {
      email: `mob09-cust-${stamp}@example.com`,
      name: 'MOB09 Customer',
      role: 'CUSTOMER',
      passwordHash: await hashPassword(`Mob09!${stamp}`),
    },
  })
  createdUserIds.push(customer.id)

  const storeA = await prisma.store.create({
    data: {
      code: `M09A${stamp}`,
      name: 'MOB09 Pharmacy A',
      address: '1 Test St',
      openUntil: '9 PM',
      status: 'active',
    },
  })
  const storeB = await prisma.store.create({
    data: {
      code: `M09B${stamp}`,
      name: 'MOB09 Pharmacy B',
      address: '2 Test St',
      openUntil: '8 PM',
      status: 'active',
    },
  })
  createdStoreIds.push(storeA.id, storeB.id)

  const first = await getOrCreateStoreThread(customer.id, storeA.id)
  const again = await getOrCreateStoreThread(customer.id, storeA.id)
  assert.equal(first.id, again.id)
  assert.equal(first.storeId, storeA.id)

  const other = await getOrCreateStoreThread(customer.id, storeB.id)
  assert.notEqual(other.id, first.id)
  assert.equal(other.storeId, storeB.id)

  await sendCustomerMessage({
    customerId: customer.id,
    storeId: storeA.id,
    text: 'Hello pharmacy A',
  })
  const listedA = await listCustomerMessages({ customerId: customer.id, storeId: storeA.id })
  const listedB = await listCustomerMessages({ customerId: customer.id, storeId: storeB.id })
  assert.ok(listedA.messages.some((m) => m.text.includes('pharmacy A')))
  assert.equal(listedB.messages.some((m) => m.text.includes('pharmacy A')), false)

  const global = await getOrCreateCustomerThread(customer.id)
  assert.equal(global.storeId, null)
  assert.notEqual(global.id, first.id)
})

test('staff cannot reply to another store thread; assigned staff can', async () => {
  const customer = await prisma.user.create({
    data: {
      email: `mob09-cust2-${stamp}@example.com`,
      name: 'MOB09 Customer 2',
      role: 'CUSTOMER',
      passwordHash: await hashPassword(`Mob09!${stamp}`),
    },
  })
  const staffAllowed = await prisma.user.create({
    data: {
      email: `mob09-staff-ok-${stamp}@example.com`,
      name: 'MOB09 Staff OK',
      role: 'STAFF',
      deskRole: 'PHARMACIST',
      passwordHash: await hashPassword(`Mob09!${stamp}`),
    },
  })
  const staffDenied = await prisma.user.create({
    data: {
      email: `mob09-staff-no-${stamp}@example.com`,
      name: 'MOB09 Staff No',
      role: 'STAFF',
      deskRole: 'PHARMACIST',
      passwordHash: await hashPassword(`Mob09!${stamp}`),
    },
  })
  createdUserIds.push(customer.id, staffAllowed.id, staffDenied.id)

  const storeA = await prisma.store.create({
    data: {
      code: `M09C${stamp}`,
      name: 'MOB09 Pharmacy C',
      address: '3 Test St',
      openUntil: '9 PM',
      status: 'active',
    },
  })
  const storeB = await prisma.store.create({
    data: {
      code: `M09D${stamp}`,
      name: 'MOB09 Pharmacy D',
      address: '4 Test St',
      openUntil: '9 PM',
      status: 'active',
    },
  })
  createdStoreIds.push(storeA.id, storeB.id)

  const assignment = await prisma.storeAssignment.create({
    data: {
      userId: staffAllowed.id,
      storeId: storeA.id,
      deskRole: 'PHARMACIST',
    },
  })
  createdAssignmentIds.push(assignment.id)

  const otherAssignment = await prisma.storeAssignment.create({
    data: {
      userId: staffDenied.id,
      storeId: storeB.id,
      deskRole: 'PHARMACIST',
    },
  })
  createdAssignmentIds.push(otherAssignment.id)

  const thread = await getOrCreateStoreThread(customer.id, storeA.id)
  const allowedActor = {
    id: staffAllowed.id,
    email: staffAllowed.email,
    name: staffAllowed.name,
    role: 'STAFF' as const,
    storeId: storeA.id,
  }
  const deniedActor = {
    id: staffDenied.id,
    email: staffDenied.email,
    name: staffDenied.name,
    role: 'STAFF' as const,
    storeId: storeB.id,
  }

  const ok = await sendStaffMessage({
    threadId: thread.id,
    text: 'We can help from pharmacy A',
    actor: allowedActor,
  })
  assert.equal(ok.from, 'staff')

  await assert.rejects(
    () =>
      sendStaffMessage({
        threadId: thread.id,
        text: 'Should fail',
        actor: deniedActor,
      }),
    (error: unknown) => error instanceof HttpError && error.status === 403,
  )
})
