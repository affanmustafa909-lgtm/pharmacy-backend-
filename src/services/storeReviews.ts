import type { OrderStatus, Prisma } from '@prisma/client'
import { Prisma as PrismaNamespace } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'

export const COMPLETED_ORDER_STATUSES: OrderStatus[] = ['delivered', 'collected']
export const REVIEW_COMMENT_MAX = 1000

export function isCompletedOrderStatus(status: OrderStatus) {
  return COMPLETED_ORDER_STATUSES.includes(status)
}

/** Average of integer star ratings, one decimal place (matches existing Store.rating style). */
export function averageStoreRating(ratings: number[]) {
  if (ratings.length === 0) return 0
  const sum = ratings.reduce((total, value) => total + value, 0)
  return Math.round((sum / ratings.length) * 10) / 10
}

export function mapStoreReview(review: {
  id: string
  rating: number
  comment: string
  createdAt: Date
  updatedAt: Date
  order: { number: string; status: OrderStatus }
  store: { id: string; name: string }
}) {
  return {
    id: review.id,
    rating: review.rating,
    comment: review.comment,
    createdAt: review.createdAt.toISOString(),
    updatedAt: review.updatedAt.toISOString(),
    orderNumber: review.order.number,
    orderStatus: review.order.status,
    storeId: review.store.id,
    storeName: review.store.name,
  }
}

async function recomputeStoreRating(tx: Prisma.TransactionClient, storeId: string) {
  const rows = await tx.storeReview.findMany({
    where: { storeId },
    select: { rating: true },
  })
  const rating = averageStoreRating(rows.map((row) => row.rating))
  await tx.store.update({
    where: { id: storeId },
    data: { rating },
  })
  return rating
}

export async function submitStoreReview(input: {
  customerId: string
  orderNumber: string
  rating: number
  comment: string
}) {
  const order = await prisma.order.findFirst({
    where: { number: input.orderNumber },
    select: {
      id: true,
      number: true,
      status: true,
      customerId: true,
      storeId: true,
      store: { select: { id: true, name: true } },
      storeReview: { select: { id: true } },
    },
  })

  if (!order) throw new HttpError(404, 'Order not found')
  if (order.customerId !== input.customerId) {
    throw new HttpError(403, 'You can only review your own orders')
  }
  if (!isCompletedOrderStatus(order.status)) {
    throw new HttpError(400, 'Only completed orders can be reviewed', 'ORDER_NOT_COMPLETED')
  }
  if (order.storeReview) {
    throw new HttpError(409, 'This order already has a review', 'REVIEW_EXISTS')
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      const review = await tx.storeReview.create({
        data: {
          orderId: order.id,
          storeId: order.storeId,
          customerId: input.customerId,
          rating: input.rating,
          comment: input.comment,
        },
        include: {
          order: { select: { number: true, status: true } },
          store: { select: { id: true, name: true } },
        },
      })
      const storeRating = await recomputeStoreRating(tx, order.storeId)
      return { review, storeRating }
    })

    return {
      review: mapStoreReview(created.review),
      storeRating: created.storeRating,
    }
  } catch (error) {
    if (error instanceof PrismaNamespace.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new HttpError(409, 'This order already has a review', 'REVIEW_EXISTS')
    }
    throw error
  }
}

export async function listMyStoreReviews(customerId: string) {
  const reviews = await prisma.storeReview.findMany({
    where: { customerId },
    include: {
      order: { select: { number: true, status: true } },
      store: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
  return reviews.map(mapStoreReview)
}

export async function listAdminStoreReviews(input: {
  page?: number
  limit?: number
  rating?: number
  storeId?: string
  q?: string
}) {
  const page = Math.max(1, Math.floor(input.page || 1))
  const limit = Math.min(50, Math.max(1, Math.floor(input.limit || 20)))
  const q = input.q?.trim()
  const where: Prisma.StoreReviewWhereInput = {
    ...(input.storeId ? { storeId: input.storeId } : {}),
    ...(input.rating && input.rating >= 1 && input.rating <= 5 ? { rating: input.rating } : {}),
    ...(q
      ? {
          OR: [
            { comment: { contains: q, mode: 'insensitive' } },
            { order: { number: { contains: q, mode: 'insensitive' } } },
            { store: { name: { contains: q, mode: 'insensitive' } } },
            { customer: { name: { contains: q, mode: 'insensitive' } } },
          ],
        }
      : {}),
  }

  const [total, rows] = await Promise.all([
    prisma.storeReview.count({ where }),
    prisma.storeReview.findMany({
      where,
      include: {
        order: { select: { number: true, status: true } },
        store: { select: { id: true, name: true, code: true } },
        customer: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
  ])

  return {
    page,
    limit,
    total,
    items: rows.map((r) => ({
      ...mapStoreReview(r),
      storeCode: r.store.code,
      customerId: r.customer.id,
      customerName: r.customer.name,
      customerEmail: r.customer.email,
      status: 'published' as const,
    })),
  }
}

export async function removeStoreReviewByAdmin(id: string) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.storeReview.findUnique({
      where: { id },
      include: {
        order: { select: { number: true } },
        store: { select: { id: true, name: true } },
      },
    })
    if (!existing) throw new HttpError(404, 'Store review not found')
    await tx.storeReview.delete({ where: { id } })
    const storeRating = await recomputeStoreRating(tx, existing.storeId)
    return {
      deletedId: existing.id,
      storeId: existing.storeId,
      storeName: existing.store.name,
      orderNumber: existing.order.number,
      storeRating,
    }
  })
}
