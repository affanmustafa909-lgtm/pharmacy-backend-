import type { AuthUser } from '../lib/auth.js'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { notifyCustomer } from './notifications.js'
import { accessibleStoreIds, assertStoreAccess } from './permissions.js'

export const PHARMACIST_MESSAGE_MAX = 1000

export type ChatParty = 'patient' | 'staff'

function formatAt(date = new Date()) {
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })
}

function isUniqueConflict(error: unknown) {
  return (
    typeof error === 'object' &&
    error != null &&
    'code' in error &&
    (error as { code?: string }).code === 'P2002'
  )
}

export function mapChatMessage(message: {
  id: string
  from: string
  text: string
  at: string
  createdAt: Date
}) {
  const from: ChatParty = message.from === 'staff' ? 'staff' : 'patient'
  return {
    id: message.id,
    from,
    text: message.text,
    at: message.at || formatAt(message.createdAt),
    createdAt: message.createdAt.toISOString(),
  }
}

function mapStoreSummary(store: {
  id: string
  name: string
  address: string
  openUntil: string
  pharmacist: string
} | null) {
  if (!store) return null
  return {
    id: store.id,
    name: store.name,
    address: store.address,
    openUntil: store.openUntil,
    pharmacist: store.pharmacist || undefined,
  }
}

export async function assertStoreEligibleForMessaging(storeId: string) {
  const store = await prisma.store.findUnique({ where: { id: storeId } })
  if (!store) throw new HttpError(404, 'Pharmacy not found')
  if (store.status === 'archived' || store.status === 'draft') {
    throw new HttpError(400, 'This pharmacy is not available for messaging')
  }
  return store
}

/**
 * Legacy MOB-06 global consultation thread (storeId = null).
 * One per customer — enforced by partial unique index + race-safe create.
 */
export async function getOrCreateCustomerThread(customerId: string) {
  const existing = await prisma.messageThread.findFirst({
    where: { customerId, storeId: null },
    include: { store: true },
    orderBy: { id: 'asc' },
  })
  if (existing) return existing
  try {
    return await prisma.messageThread.create({
      data: {
        customerId,
        storeId: null,
        online: true,
        unread: 0,
      },
      include: { store: true },
    })
  } catch (error) {
    if (!isUniqueConflict(error)) throw error
    const again = await prisma.messageThread.findFirst({
      where: { customerId, storeId: null },
      include: { store: true },
      orderBy: { id: 'asc' },
    })
    if (again) return again
    throw error
  }
}

/**
 * Pharmacy-specific thread for MOB-09. Separate conversation per store.
 */
export async function getOrCreateStoreThread(customerId: string, storeId: string) {
  await assertStoreEligibleForMessaging(storeId)
  const existing = await prisma.messageThread.findUnique({
    where: { customerId_storeId: { customerId, storeId } },
    include: { store: true },
  })
  if (existing) return existing
  try {
    return await prisma.messageThread.create({
      data: {
        customerId,
        storeId,
        online: true,
        unread: 0,
      },
      include: { store: true },
    })
  } catch (error) {
    if (!isUniqueConflict(error)) throw error
    const again = await prisma.messageThread.findUnique({
      where: { customerId_storeId: { customerId, storeId } },
      include: { store: true },
    })
    if (again) return again
    throw error
  }
}

export async function resolveCustomerThread(customerId: string, storeId?: string | null) {
  if (storeId) return getOrCreateStoreThread(customerId, storeId)
  return getOrCreateCustomerThread(customerId)
}

function mapThreadPayload(thread: {
  id: string
  customerId: string
  storeId: string | null
  online: boolean
  unread: number
  store: {
    id: string
    name: string
    address: string
    openUntil: string
    pharmacist: string
  } | null
}) {
  return {
    id: thread.id,
    customerId: thread.customerId,
    storeId: thread.storeId,
    online: thread.online,
    unread: thread.unread,
    store: mapStoreSummary(thread.store),
  }
}

export async function getCustomerThreadForCustomer(customerId: string, storeId?: string | null) {
  const thread = await resolveCustomerThread(customerId, storeId)
  const messages = await prisma.message.findMany({
    where: { threadId: thread.id },
    orderBy: { createdAt: 'asc' },
    take: 200,
  })
  return {
    thread: mapThreadPayload(thread),
    messages: messages.map(mapChatMessage),
  }
}

export async function listCustomerMessages(input: {
  customerId: string
  storeId?: string | null
  after?: string
  limit?: number
}) {
  const thread = await resolveCustomerThread(input.customerId, input.storeId)
  const take = Math.min(Math.max(input.limit ?? 100, 1), 200)
  const afterDate = input.after ? new Date(input.after) : null
  if (input.after && Number.isNaN(afterDate?.getTime())) {
    throw new HttpError(400, 'Invalid after timestamp')
  }

  const messages = await prisma.message.findMany({
    where: {
      threadId: thread.id,
      ...(afterDate ? { createdAt: { gt: afterDate } } : {}),
    },
    orderBy: { createdAt: 'asc' },
    take,
  })

  if (!input.after && thread.unread > 0) {
    await prisma.messageThread.update({
      where: { id: thread.id },
      data: { unread: 0 },
    })
  }

  return {
    threadId: thread.id,
    storeId: thread.storeId,
    store: mapStoreSummary(thread.store),
    messages: messages.map(mapChatMessage),
  }
}

export async function sendCustomerMessage(input: {
  customerId: string
  text: string
  storeId?: string | null
}) {
  const text = input.text.trim()
  if (!text) throw new HttpError(400, 'Type a message first')
  if (text.length > PHARMACIST_MESSAGE_MAX) {
    throw new HttpError(400, `Keep messages under ${PHARMACIST_MESSAGE_MAX} characters`)
  }

  const thread = await resolveCustomerThread(input.customerId, input.storeId)
  const created = await prisma.message.create({
    data: {
      threadId: thread.id,
      from: 'patient',
      text,
      at: formatAt(),
    },
  })

  await prisma.messageThread.update({
    where: { id: thread.id },
    data: {
      online: true,
      unread: { increment: 1 },
    },
  })

  return mapChatMessage(created)
}

export async function assertStaffCanAccessThread(user: AuthUser, threadId: string) {
  const thread = await prisma.messageThread.findUnique({
    where: { id: threadId },
    include: { store: true },
  })
  if (!thread) throw new HttpError(404, 'Conversation not found')

  // Legacy global consultation: any authenticated staff/admin may participate (MOB-06).
  if (!thread.storeId) {
    if (user.role !== 'ADMIN' && user.role !== 'STAFF') {
      throw new HttpError(403, 'You cannot access this conversation')
    }
    return thread
  }

  await assertStoreAccess(user, thread.storeId)
  return thread
}

export async function sendStaffMessage(input: {
  threadId: string
  text: string
  staffName?: string
  actor?: AuthUser
}) {
  const text = input.text.trim()
  if (!text) throw new HttpError(400, 'Type a message first')
  if (text.length > PHARMACIST_MESSAGE_MAX) {
    throw new HttpError(400, `Keep messages under ${PHARMACIST_MESSAGE_MAX} characters`)
  }

  const thread = input.actor
    ? await assertStaffCanAccessThread(input.actor, input.threadId)
    : await prisma.messageThread.findUnique({ where: { id: input.threadId } })
  if (!thread) throw new HttpError(404, 'Conversation not found')

  const created = await prisma.message.create({
    data: {
      threadId: thread.id,
      from: 'staff',
      text,
      at: formatAt(),
    },
  })

  await prisma.messageThread.update({
    where: { id: thread.id },
    data: { unread: 0, online: true },
  })

  await notifyCustomer({
    customerId: thread.customerId,
    type: 'pharmacist_message',
    title: 'Pharmacist reply',
    body: 'Your pharmacist sent a new message. Open the conversation to read it.',
    data: {
      kind: 'pharmacist_message',
      threadId: thread.id,
      ...(thread.storeId ? { storeId: thread.storeId } : {}),
    },
  })

  return mapChatMessage(created)
}

export async function assertCustomerOwnsThread(customerId: string, threadId: string) {
  const thread = await prisma.messageThread.findUnique({ where: { id: threadId } })
  if (!thread || thread.customerId !== customerId) {
    throw new HttpError(404, 'Conversation not found')
  }
  return thread
}

/** Prisma where clause for staff inbox: assigned stores + legacy global threads. */
export async function staffThreadWhere(actor: AuthUser) {
  const allowed = await accessibleStoreIds(actor)
  if (allowed == null) return {}
  if (!allowed.length) {
    return { storeId: null }
  }
  return {
    OR: [{ storeId: { in: allowed } }, { storeId: null }],
  }
}
