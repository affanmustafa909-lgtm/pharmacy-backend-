import { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { HttpError } from '../lib/http.js'

export async function submitRiderReview(input: {
  customerId: string
  orderNumber: string
  rating: number
  comment?: string
}) {
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) {
    throw new HttpError(400, 'Rating must be between 1 and 5', 'RIDER_REVIEW_INVALID_RATING')
  }

  const order = await prisma.order.findUnique({
    where: { number: input.orderNumber },
    select: {
      id: true,
      number: true,
      status: true,
      customerId: true,
      riderId: true,
      storeId: true,
      riderReview: { select: { id: true } },
    },
  })
  if (!order) throw new HttpError(404, 'Order not found')
  if (order.customerId !== input.customerId) throw new HttpError(403, 'You can only review your own orders')
  if (order.status !== 'delivered') throw new HttpError(400, 'Only delivered orders can be rider-reviewed', 'ORDER_NOT_DELIVERED')
  if (!order.riderId) throw new HttpError(400, 'This delivered order has no rider', 'RIDER_NOT_FOUND')
  if (order.riderReview) throw new HttpError(409, 'This order already has a rider review', 'RIDER_REVIEW_EXISTS')

  try {
    return await prisma.$transaction(async (tx) => {
      const review = await tx.riderReview.create({
        data: {
          orderId: order.id,
          riderId: order.riderId!,
          customerId: input.customerId,
          storeId: order.storeId,
          rating: input.rating,
          comment: input.comment?.trim() || '',
          status: 'published',
        },
        include: {
          rider: { select: { id: true, name: true } },
          order: { select: { number: true, status: true } },
        },
      })
      await tx.orderActivity.create({
        data: {
          orderId: order.id,
          label: 'Rider review submitted',
          detail: `${input.rating} stars`,
          actor: 'Customer',
        },
      })
      return review
    })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new HttpError(409, 'This order already has a rider review', 'RIDER_REVIEW_EXISTS')
    }
    throw error
  }
}

export function summarizeRiderReviews(rows: Array<{ rating: number; status: string }>) {
  const published = rows.filter((row) => row.status === 'published')
  if (published.length === 0) {
    return { averageRating: null, reviewCount: 0, distribution: null }
  }
  const distribution = Object.fromEntries([1, 2, 3, 4, 5].map((rating) => [rating, published.filter((row) => row.rating === rating).length]))
  const averageRating = Math.round((published.reduce((sum, row) => sum + row.rating, 0) / published.length) * 10) / 10
  return { averageRating, reviewCount: published.length, distribution }
}

export async function getRiderReviewSummary(riderId: string, window?: { from: Date | null; to: Date | null }) {
  const where = { riderId, status: 'published' as const, ...(window && (window.from || window.to) ? {
    createdAt: { ...(window.from ? { gte: window.from } : {}), ...(window.to ? { lte: window.to } : {}) },
  } : {}) }
  const [count, aggregate, distribution] = await Promise.all([
    prisma.riderReview.count({ where }),
    prisma.riderReview.aggregate({ where, _avg: { rating: true } }),
    prisma.riderReview.groupBy({
      by: ['rating'],
      where,
      _count: { _all: true },
    }),
  ])
  return {
    averageRating: count > 0 ? Math.round((aggregate._avg.rating ?? 0) * 10) / 10 : null,
    reviewCount: count,
    distribution: count > 0
      ? Object.fromEntries([1, 2, 3, 4, 5].map((rating) => [rating, distribution.find((row) => row.rating === rating)?._count._all ?? 0]))
      : null,
  }
}

export async function listRiderReviews(riderId: string, page = 1, limit = 20) {
  const safePage = Math.max(1, Math.floor(page))
  const safeLimit = Math.min(50, Math.max(1, Math.floor(limit)))
  const where = { riderId, status: 'published' as const }
  const [total, rows] = await Promise.all([
    prisma.riderReview.count({ where }),
    prisma.riderReview.findMany({
      where,
      include: {
        customer: { select: { id: true, name: true } },
        order: { select: { number: true, status: true, deliveredAt: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
    }),
  ])
  return {
    total,
    page: safePage,
    limit: safeLimit,
    items: rows.map((row) => ({
      id: row.id,
      riderId: row.riderId,
      orderNumber: row.order.number,
      customerName: row.customer.name,
      rating: row.rating,
      comment: row.comment,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      deliveredAt: row.order.deliveredAt?.toISOString() ?? null,
    })),
  }
}

export async function listMyRiderReviews(customerId: string) {
  const rows = await prisma.riderReview.findMany({
    where: { customerId },
    include: { rider: { select: { id: true, name: true } }, order: { select: { number: true } } },
    orderBy: { createdAt: 'desc' },
  })
  return rows.map((row) => ({
    id: row.id,
    riderId: row.riderId,
    riderName: row.rider.name,
    orderNumber: row.order.number,
    rating: row.rating,
    comment: row.comment,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
  }))
}
