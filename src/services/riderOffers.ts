import type { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { HttpError } from '../lib/http.js'
import { requireAvailableRider } from './networkRiders.js'

const ACTIONABLE = new Set(['pending', 'notified'])

function offerTtlMs() {
  const raw = Number(process.env.RIDER_OFFER_TTL_MS ?? 30 * 60 * 1000)
  return Number.isFinite(raw) && raw > 0 ? raw : 30 * 60 * 1000
}

export async function createRiderDeliveryOffer(input: {
  orderId: string
  riderId: string
  storeId: string
  expiresAt: Date
  actorId?: string
  note?: string
}) {
  if (input.expiresAt.getTime() <= Date.now()) {
    throw new HttpError(400, 'Offer expiry must be in the future')
  }

  return prisma.$transaction(async (tx) => {
    const active = await tx.riderDeliveryOffer.findFirst({
      where: { orderId: input.orderId, status: { in: ['pending', 'notified'] } },
      select: { id: true, riderId: true },
    })
    if (active) {
      throw new HttpError(409, 'This order already has an active rider offer', 'OFFER_ACTIVE')
    }

    const existing = await tx.riderDeliveryOffer.findUnique({
      where: { orderId_riderId: { orderId: input.orderId, riderId: input.riderId } },
    })
    if (existing) {
      throw new HttpError(409, 'An offer already exists for this rider and order', 'OFFER_EXISTS')
    }

    const offer = await tx.riderDeliveryOffer.create({
      data: {
        orderId: input.orderId,
        riderId: input.riderId,
        storeId: input.storeId,
        expiresAt: input.expiresAt,
        responseNote: input.note?.trim() || '',
      },
    })
    await tx.riderDeliveryOfferEvent.create({
      data: { offerId: offer.id, type: 'pending', actorId: input.actorId, note: input.note?.trim() || 'Offer created' },
    })
    return offer
  })
}

export async function notifyRiderDeliveryOffer(offerId: string, riderId: string) {
  return prisma.$transaction(async (tx) => {
    const offer = await tx.riderDeliveryOffer.findFirst({ where: { id: offerId, riderId } })
    if (!offer) throw new HttpError(404, 'Offer not found')
    if (offer.status !== 'pending') throw new HttpError(409, 'Offer is no longer actionable')
    if (offer.expiresAt.getTime() <= Date.now()) {
      await expireOfferTx(tx, offer.id)
      throw new HttpError(409, 'Offer expired', 'OFFER_EXPIRED')
    }
    const updated = await tx.riderDeliveryOffer.updateMany({
      where: { id: offer.id, riderId, status: 'pending' },
      data: { status: 'notified', notifiedAt: new Date(), version: { increment: 1 } },
    })
    if (updated.count !== 1) {
      throw new HttpError(409, 'Offer is no longer actionable', 'OFFER_NOT_ACTIONABLE')
    }
    await tx.riderDeliveryOfferEvent.create({ data: { offerId: offer.id, type: 'notified', note: 'Rider notified' } })
    return tx.riderDeliveryOffer.findUniqueOrThrow({ where: { id: offer.id } })
  })
}

async function expireOfferTx(tx: Prisma.TransactionClient, offerId: string) {
  const now = new Date()
  const updated = await tx.riderDeliveryOffer.updateMany({
    where: { id: offerId, status: { in: ['pending', 'notified'] } },
    data: { status: 'expired', expiredAt: now, version: { increment: 1 } },
  })
  if (updated.count === 1) {
    await tx.riderDeliveryOfferEvent.create({ data: { offerId, type: 'expired', note: 'Offer expired' } })
  }
}

export async function expireRiderDeliveryOffers(riderId?: string) {
  const now = new Date()
  const offers = await prisma.riderDeliveryOffer.findMany({
    where: {
      ...(riderId ? { riderId } : {}),
      status: { in: ['pending', 'notified'] },
      expiresAt: { lte: now },
    },
    select: { id: true },
  })
  if (offers.length > 0) {
    await prisma.$transaction(async (tx) => {
      for (const offer of offers) await expireOfferTx(tx, offer.id)
    })
  }
  return offers.length
}

export async function respondToRiderDeliveryOffer(input: {
  offerId: string
  riderId: string
  response: 'accepted' | 'rejected'
  note?: string
}) {
  return prisma.$transaction(async (tx) => {
    const offer = await tx.riderDeliveryOffer.findFirst({
      where: { id: input.offerId, riderId: input.riderId },
      include: { order: { select: { id: true, number: true, riderId: true, status: true, storeId: true } } },
    })
    if (!offer) throw new HttpError(404, 'Offer not found')
    if (!ACTIONABLE.has(offer.status)) throw new HttpError(409, 'Offer is no longer actionable', 'OFFER_NOT_ACTIONABLE')
    if (offer.expiresAt.getTime() <= Date.now()) {
      await expireOfferTx(tx, offer.id)
      throw new HttpError(409, 'Offer expired', 'OFFER_EXPIRED')
    }
    const responseNote = input.note?.trim() || ''

    if (input.response === 'accepted') {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${offer.orderId} FOR UPDATE`
      await requireAvailableRider(tx, input.riderId, offer.orderId)
      if (offer.order.riderId && offer.order.riderId !== input.riderId) {
        throw new HttpError(409, 'This order is already assigned to another rider', 'ORDER_ASSIGNED')
      }
      const acceptedOrder = await tx.order.updateMany({
        where: {
          id: offer.orderId,
          ...(offer.order.riderId ? { riderId: offer.order.riderId } : { riderId: null }),
          status: offer.order.status,
        },
        data: { riderId: input.riderId },
      })
      if (acceptedOrder.count !== 1) throw new HttpError(409, 'This order changed or was reassigned', 'ORDER_STATUS_CONFLICT')

      const updated = await tx.riderDeliveryOffer.updateMany({
        where: { id: offer.id, riderId: input.riderId, status: { in: ['pending', 'notified'] } },
        data: {
          status: 'accepted',
          acceptedAt: new Date(),
          responseNote,
          version: { increment: 1 },
        },
      })
      if (updated.count !== 1) {
        throw new HttpError(409, 'Offer is no longer actionable', 'OFFER_NOT_ACTIONABLE')
      }
      await tx.riderDeliveryOfferEvent.create({
        data: { offerId: offer.id, type: 'accepted', actorId: input.riderId, note: responseNote || 'Rider accepted' },
      })
      const others = await tx.riderDeliveryOffer.findMany({
        where: { orderId: offer.orderId, id: { not: offer.id }, status: { in: ['pending', 'notified'] } },
        select: { id: true },
      })
      if (others.length > 0) {
        const now = new Date()
        await tx.riderDeliveryOffer.updateMany({
          where: { id: { in: others.map((item) => item.id) }, status: { in: ['pending', 'notified'] } },
          data: { status: 'cancelled', cancelledAt: now, version: { increment: 1 } },
        })
        await tx.riderDeliveryOfferEvent.createMany({
          data: others.map((item) => ({
            offerId: item.id,
            type: 'cancelled' as const,
            note: 'Order accepted by another rider',
          })),
        })
      }
      return tx.riderDeliveryOffer.findUniqueOrThrow({ where: { id: offer.id } })
    }

    const updated = await tx.riderDeliveryOffer.updateMany({
      where: { id: offer.id, riderId: input.riderId, status: { in: ['pending', 'notified'] } },
      data: {
        status: 'rejected',
        rejectedAt: new Date(),
        responseNote,
        version: { increment: 1 },
      },
    })
    if (updated.count !== 1) {
      throw new HttpError(409, 'Offer is no longer actionable', 'OFFER_NOT_ACTIONABLE')
    }

    // If this was a live assignment notification and the order is still only placed,
    // declining the offer releases the order for reassignment.
    if (offer.order.riderId === input.riderId && offer.order.status === 'placed') {
      const cleared = await tx.order.updateMany({
        where: { id: offer.orderId, riderId: input.riderId, status: 'placed' },
        data: { riderId: null },
      })
      if (cleared.count === 1) {
        const rider = await tx.rider.findUnique({ where: { id: input.riderId }, select: { name: true } })
        await tx.orderActivity.create({
          data: {
            orderId: offer.orderId,
            label: 'Rider declined assignment',
            detail: responseNote || 'Declined delivery offer',
            actor: `[rider:${input.riderId}] ${rider?.name ?? 'Rider'}`,
          },
        })
        await tx.notice.create({
          data: {
            title: 'Delivery unassigned',
            body: `${offer.order.number} was declined by ${rider?.name ?? 'the rider'}. Assign another rider.`,
            at: 'Just now',
            page: 'orders',
          },
        })
      }
    }

    await tx.riderDeliveryOfferEvent.create({
      data: { offerId: offer.id, type: 'rejected', actorId: input.riderId, note: responseNote || 'Rider rejected' },
    })
    return tx.riderDeliveryOffer.findUniqueOrThrow({ where: { id: offer.id } })
  })
}

export async function cancelRiderDeliveryOffer(input: {
  offerId: string
  actorId?: string
  note?: string
  reassigned?: boolean
}) {
  return prisma.$transaction(async (tx) => {
    const offer = await tx.riderDeliveryOffer.findUnique({ where: { id: input.offerId } })
    if (!offer) throw new HttpError(404, 'Offer not found')
    if (!ACTIONABLE.has(offer.status)) throw new HttpError(409, 'Offer is no longer actionable', 'OFFER_NOT_ACTIONABLE')
    const status = input.reassigned ? ('reassigned' as const) : ('cancelled' as const)
    const now = new Date()
    const updated = await tx.riderDeliveryOffer.updateMany({
      where: { id: offer.id, status: { in: ['pending', 'notified'] } },
      data: {
        status,
        ...(input.reassigned ? { reassignedAt: now } : { cancelledAt: now }),
        responseNote: input.note?.trim() || '',
        version: { increment: 1 },
      },
    })
    if (updated.count !== 1) {
      throw new HttpError(409, 'Offer is no longer actionable', 'OFFER_NOT_ACTIONABLE')
    }
    await tx.riderDeliveryOfferEvent.create({
      data: {
        offerId: offer.id,
        type: status,
        actorId: input.actorId,
        note: input.note?.trim() || (input.reassigned ? 'Offer reassigned' : 'Offer cancelled'),
      },
    })
    return tx.riderDeliveryOffer.findUniqueOrThrow({ where: { id: offer.id } })
  })
}

/**
 * Production hook for manual assignment/reassignment: records a rider-scoped offer
 * notification so the rider can accept/reject it and acceptance-rate analytics have
 * real lifecycle data. Other active offers for the order are marked reassigned.
 */
export async function ensureRiderAssignmentOffer(input: {
  orderId: string
  riderId: string
  storeId: string
  actorId?: string
  note?: string
}) {
  const now = new Date()
  const expiresAt = new Date(now.getTime() + offerTtlMs())
  return prisma.$transaction(async (tx) => {
    const activeOthers = await tx.riderDeliveryOffer.findMany({
      where: {
        orderId: input.orderId,
        riderId: { not: input.riderId },
        status: { in: ['pending', 'notified'] },
      },
      select: { id: true },
    })
    if (activeOthers.length > 0) {
      await tx.riderDeliveryOffer.updateMany({
        where: { id: { in: activeOthers.map((item) => item.id) }, status: { in: ['pending', 'notified'] } },
        data: {
          status: 'reassigned',
          reassignedAt: now,
          responseNote: 'Order assigned to another rider',
          version: { increment: 1 },
        },
      })
      await tx.riderDeliveryOfferEvent.createMany({
        data: activeOthers.map((item) => ({
          offerId: item.id,
          type: 'reassigned' as const,
          actorId: input.actorId,
          note: 'Order assigned to another rider',
        })),
      })
    }

    const existing = await tx.riderDeliveryOffer.findUnique({
      where: { orderId_riderId: { orderId: input.orderId, riderId: input.riderId } },
    })
    if (existing) {
      if (ACTIONABLE.has(existing.status)) return existing
      const reopened = await tx.riderDeliveryOffer.update({
        where: { id: existing.id },
        data: {
          status: 'notified',
          notifiedAt: now,
          expiresAt,
          acceptedAt: null,
          rejectedAt: null,
          expiredAt: null,
          cancelledAt: null,
          reassignedAt: null,
          responseNote: '',
          version: { increment: 1 },
        },
      })
      await tx.riderDeliveryOfferEvent.create({
        data: {
          offerId: existing.id,
          type: 'notified',
          actorId: input.actorId,
          note: input.note?.trim() || 'Offer reissued on assignment',
        },
      })
      return reopened
    }

    const offer = await tx.riderDeliveryOffer.create({
      data: {
        orderId: input.orderId,
        riderId: input.riderId,
        storeId: input.storeId,
        status: 'notified',
        notifiedAt: now,
        expiresAt,
        responseNote: '',
      },
    })
    await tx.riderDeliveryOfferEvent.create({
      data: {
        offerId: offer.id,
        type: 'notified',
        actorId: input.actorId,
        note: input.note?.trim() || 'Offer created on assignment',
      },
    })
    return offer
  })
}

export async function acceptRiderAssignmentOffer(orderId: string, riderId: string) {
  return prisma.$transaction(async (tx) => {
    const offer = await tx.riderDeliveryOffer.findUnique({
      where: { orderId_riderId: { orderId, riderId } },
    })
    if (!offer || !ACTIONABLE.has(offer.status)) return null
    if (offer.expiresAt.getTime() <= Date.now()) {
      await expireOfferTx(tx, offer.id)
      return null
    }
    const updated = await tx.riderDeliveryOffer.updateMany({
      where: { id: offer.id, status: { in: ['pending', 'notified'] } },
      data: { status: 'accepted', acceptedAt: new Date(), version: { increment: 1 } },
    })
    if (updated.count !== 1) return null
    await tx.riderDeliveryOfferEvent.create({
      data: { offerId: offer.id, type: 'accepted', actorId: riderId, note: 'Rider confirmed order' },
    })
    return tx.riderDeliveryOffer.findUniqueOrThrow({ where: { id: offer.id } })
  })
}

export async function rejectRiderAssignmentOffer(orderId: string, riderId: string, note?: string) {
  return prisma.$transaction(async (tx) => {
    const offer = await tx.riderDeliveryOffer.findUnique({
      where: { orderId_riderId: { orderId, riderId } },
    })
    if (!offer || !ACTIONABLE.has(offer.status)) return null
    if (offer.expiresAt.getTime() <= Date.now()) {
      await expireOfferTx(tx, offer.id)
      return null
    }
    const responseNote = note?.trim() || ''
    const updated = await tx.riderDeliveryOffer.updateMany({
      where: { id: offer.id, status: { in: ['pending', 'notified'] } },
      data: { status: 'rejected', rejectedAt: new Date(), responseNote, version: { increment: 1 } },
    })
    if (updated.count !== 1) return null
    await tx.riderDeliveryOfferEvent.create({
      data: { offerId: offer.id, type: 'rejected', actorId: riderId, note: responseNote || 'Rider declined order' },
    })
    return tx.riderDeliveryOffer.findUniqueOrThrow({ where: { id: offer.id } })
  })
}

export function calculateAcceptanceRate(offers: Array<{ status: string }>) {
  const eligible = offers.filter((offer) => ['accepted', 'rejected', 'expired'].includes(offer.status))
  if (eligible.length === 0) return null
  const accepted = eligible.filter((offer) => offer.status === 'accepted').length
  return Math.round((accepted / eligible.length) * 1000) / 10
}

export async function getRiderOfferSummary(riderId: string, window?: { from: Date | null; to: Date | null }) {
  const rows = await prisma.riderDeliveryOffer.findMany({
    where: { riderId, ...(window && (window.from || window.to) ? {
      createdAt: { ...(window.from ? { gte: window.from } : {}), ...(window.to ? { lte: window.to } : {}) },
    } : {}) },
    select: { status: true },
  })
  return {
    acceptedCount: rows.filter((row) => row.status === 'accepted').length,
    rejectedCount: rows.filter((row) => row.status === 'rejected').length,
    expiredCount: rows.filter((row) => row.status === 'expired').length,
    cancelledCount: rows.filter((row) => row.status === 'cancelled').length,
    reassignedCount: rows.filter((row) => row.status === 'reassigned').length,
    acceptanceRate: calculateAcceptanceRate(rows),
    denominator: rows.filter((row) => ['accepted', 'rejected', 'expired'].includes(row.status)).length,
  }
}
