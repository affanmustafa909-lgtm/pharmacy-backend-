import { Router } from 'express'
import { z } from 'zod'
import { getStoreOrderEligibility } from '../domain/storeAvailability.js'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'

export const messagesRouter = Router()
messagesRouter.use(requireAuth, requireRole('CUSTOMER'))

function mapMessage(message: { id: string; from: string; text: string; at: string; createdAt: Date }) {
  return {
    id: message.id,
    from: message.from === 'staff' ? ('staff' as const) : ('patient' as const),
    text: message.text,
    at: message.at,
    createdAt: message.createdAt.toISOString(),
  }
}

async function resolveStore(storeId?: string) {
  if (!storeId) return null
  const store = await prisma.store.findFirst({
    where: {
      id: storeId,
      status: { in: ['active', 'paused', 'draft'] },
    },
  })
  if (!store) throw new HttpError(404, 'Pharmacy not found')
  return store
}

function storePayload(store: {
  id: string
  name: string
  address: string
  openUntil: string
  pharmacist: string
  status: string
  isOpen: boolean
  acceptingOrders: boolean
  weeklyHours: unknown
  closedDays: unknown
  holidayHours: unknown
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

function isMessagingOnline(store: Parameters<typeof storePayload>[0], threadOnline: boolean) {
  if (!store) return threadOnline
  const eligibility = getStoreOrderEligibility(store)
  return Boolean(store.isOpen && eligibility.eligible)
}

async function getOrCreateThread(customerId: string) {
  const existing = await prisma.messageThread.findFirst({
    where: { customerId },
    orderBy: { id: 'asc' },
  })
  if (existing) return existing
  return prisma.messageThread.create({
    data: {
      customerId,
      online: true,
      unread: 0,
    },
  })
}

messagesRouter.get('/mine', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim() || undefined
    const store = await resolveStore(storeId)
    const thread = await getOrCreateThread(req.user!.id)
    const messages = await prisma.message.findMany({
      where: { threadId: thread.id },
      orderBy: { createdAt: 'asc' },
      take: 200,
    })

    const online = isMessagingOnline(store, thread.online)
    res.json({
      thread: {
        id: thread.id,
        customerId: thread.customerId,
        storeId: store?.id ?? null,
        online,
        unread: thread.unread,
        store: storePayload(store),
      },
      messages: messages.map(mapMessage),
    })
  } catch (error) {
    next(error)
  }
})

messagesRouter.get('/mine/messages', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim() || undefined
    const after = String(req.query.after ?? '').trim() || undefined
    const store = await resolveStore(storeId)
    const thread = await getOrCreateThread(req.user!.id)

    const afterDate = after ? new Date(after) : null
    const messages = await prisma.message.findMany({
      where: {
        threadId: thread.id,
        ...(afterDate && !Number.isNaN(afterDate.getTime())
          ? { createdAt: { gt: afterDate } }
          : {}),
      },
      orderBy: { createdAt: 'asc' },
      take: 100,
    })

    res.json({
      threadId: thread.id,
      storeId: store?.id ?? null,
      store: storePayload(store),
      messages: messages.map(mapMessage),
    })
  } catch (error) {
    next(error)
  }
})

messagesRouter.post('/mine/messages', async (req, res, next) => {
  try {
    const body = z
      .object({
        text: z.string().trim().min(1, 'Enter a message').max(1000),
        storeId: z.string().trim().min(1).optional(),
      })
      .parse(req.body)

    const store = await resolveStore(body.storeId)
    const thread = await getOrCreateThread(req.user!.id)
    const at = new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })

    const message = await prisma.message.create({
      data: {
        threadId: thread.id,
        from: 'patient',
        text: body.text,
        at,
      },
    })

    await prisma.messageThread.update({
      where: { id: thread.id },
      data: { unread: { increment: 1 }, online: true },
    })

    // Soft auto-ack so the customer always gets a reply while staff is offline.
    if (!isMessagingOnline(store, true)) {
      await prisma.message.create({
        data: {
          threadId: thread.id,
          from: 'staff',
          text: store
            ? `${store.name} received your message. A pharmacist will reply during store hours (open until ${store.openUntil}).`
            : 'Thanks — your pharmacy team received your message and will reply during store hours.',
          at: new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
        },
      })
    }

    res.status(201).json({
      message: mapMessage(message),
      store: storePayload(store),
    })
  } catch (error) {
    next(error)
  }
})
