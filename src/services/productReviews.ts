import type { Prisma, ProductReviewStatus } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { notifyCustomer } from './notifications.js'
import { writeAudit } from './permissions.js'
import { averageStoreRating, isCompletedOrderStatus, REVIEW_COMMENT_MAX } from './storeReviews.js'

type DbClient = Prisma.TransactionClient | typeof prisma

export const PRODUCT_REVIEW_MAX_PHOTOS = 5

function normalizePhotos(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).slice(0, PRODUCT_REVIEW_MAX_PHOTOS)
}

function maskCustomerName(name: string) {
  const trimmed = name.trim()
  if (!trimmed) return 'Verified customer'
  const parts = trimmed.split(/\s+/)
  if (parts.length === 1) {
    return parts[0].length <= 2 ? parts[0] : `${parts[0][0]}***${parts[0].slice(-1)}`
  }
  return `${parts[0]} ${parts[1][0]}.`
}

export function mapProductReview(row: {
  id: string
  orderId: string
  orderItemId: string
  productId: string | null
  storeId: string
  customerId: string
  productName: string
  productImageUrl: string
  rating: number
  comment: string
  photos: unknown
  status: ProductReviewStatus
  moderationNotes: string
  moderatedAt: Date | null
  createdAt: Date
  updatedAt: Date
  order?: { number: string; status: string } | null
  store?: { name: string } | null
  product?: { id: string; name: string; imageUrl: string; strength?: string; unitLabel?: string } | null
  customer?: { id: string; name: string; email: string } | null
  moderatedBy?: { id: string; name: string } | null
}) {
  return {
    id: row.id,
    orderId: row.orderId,
    orderNumber: row.order?.number ?? '',
    orderStatus: row.order?.status ?? '',
    orderItemId: row.orderItemId,
    productId: row.productId,
    productName: row.product?.name || row.productName,
    productImageUrl: row.product?.imageUrl || row.productImageUrl || '',
    productStrength: row.product?.strength ?? '',
    productUnitLabel: row.product?.unitLabel ?? '',
    storeId: row.storeId,
    storeName: row.store?.name ?? '',
    customerId: row.customerId,
    customerName: row.customer?.name ?? '',
    customerEmail: row.customer?.email ?? '',
    rating: row.rating,
    comment: row.comment,
    photos: normalizePhotos(row.photos),
    status: row.status,
    canEdit: row.status !== 'approved',
    moderationNotes: row.moderationNotes,
    moderatedBy: row.moderatedBy?.name ?? null,
    moderatedAt: row.moderatedAt ? row.moderatedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  }
}

export async function recomputeProductRating(tx: DbClient, productId: string) {
  const rows = await tx.productReview.findMany({
    where: { productId, status: 'approved' },
    select: { rating: true },
  })
  const avg = averageStoreRating(rows.map((r) => r.rating))
  await tx.product.update({
    where: { id: productId },
    data: { rating: avg, reviewCount: rows.length },
  })
  return { rating: avg, reviewCount: rows.length }
}

export async function getProductRatingSummary(productId: string) {
  const rows = await prisma.productReview.findMany({
    where: { productId, status: 'approved' },
    select: { rating: true },
  })
  const distribution: Record<1 | 2 | 3 | 4 | 5, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
  for (const r of rows) {
    if (r.rating >= 1 && r.rating <= 5) {
      distribution[r.rating as 1 | 2 | 3 | 4 | 5] += 1
    }
  }
  return {
    averageRating: averageStoreRating(rows.map((r) => r.rating)),
    totalReviews: rows.length,
    distribution,
  }
}

export async function submitProductReview(input: {
  orderItemId: string
  customerId: string
  rating: number
  comment: string
  photos?: string[]
}) {
  const rating = Math.trunc(input.rating)
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new HttpError(400, 'Choose a star rating from 1 to 5')
  }
  const comment = input.comment.trim()
  if (!comment) {
    throw new HttpError(400, 'Write a short review before submitting')
  }
  if (comment.length > REVIEW_COMMENT_MAX) {
    throw new HttpError(400, `Review must be ${REVIEW_COMMENT_MAX} characters or fewer`)
  }
  const photos = normalizePhotos(input.photos ?? [])

  try {
    return await prisma.$transaction(async (tx) => {
      const item = await tx.orderItem.findUnique({
        where: { id: input.orderItemId },
        include: {
          order: true,
          product: { select: { id: true, name: true, imageUrl: true, strength: true, unitLabel: true } },
          productReview: true,
        },
      })
      if (!item) throw new HttpError(404, 'Order item not found')
      if (item.order.customerId !== input.customerId) {
        throw new HttpError(403, 'You can only review products from your own orders')
      }
      if (!isCompletedOrderStatus(item.order.status)) {
        throw new HttpError(400, 'Only delivered or collected orders can be reviewed', 'ORDER_NOT_COMPLETED')
      }
      if (item.productReview) {
        throw new HttpError(409, 'You already reviewed this product for this order', 'REVIEW_EXISTS')
      }

      const created = await tx.productReview.create({
        data: {
          orderId: item.orderId,
          orderItemId: item.id,
          productId: item.productId,
          storeId: item.order.storeId,
          customerId: input.customerId,
          productName: item.product?.name || item.name,
          productImageUrl: item.product?.imageUrl || '',
          rating,
          comment,
          photos,
          status: 'pending',
        },
        include: {
          order: { select: { number: true, status: true } },
          store: { select: { name: true } },
          product: { select: { id: true, name: true, imageUrl: true, strength: true, unitLabel: true } },
          customer: { select: { id: true, name: true, email: true } },
        },
      })

      await tx.auditLog.create({
        data: {
          actorId: input.customerId,
          storeId: item.order.storeId,
          action: 'product_review.create',
          detail: `Submitted product review for ${created.productName} (${rating}/5)`,
          meta: { reviewId: created.id, orderItemId: item.id, productId: item.productId },
        },
      })

      await tx.notice.create({
        data: {
          title: 'New product review pending moderation',
          body: `${created.productName} · ${rating}★`,
          at: new Date().toISOString(),
          page: 'reviews',
          kind: 'product_review',
        },
      })

      return mapProductReview(created)
    })
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      (error as { code?: string }).code === 'P2002'
    ) {
      throw new HttpError(409, 'You already reviewed this product for this order', 'REVIEW_EXISTS')
    }
    throw error
  }
}

export async function updateMyProductReview(input: {
  id: string
  customerId: string
  rating: number
  comment: string
  photos?: string[]
}) {
  const rating = Math.trunc(input.rating)
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new HttpError(400, 'Choose a star rating from 1 to 5')
  }
  const comment = input.comment.trim()
  if (!comment) {
    throw new HttpError(400, 'Write a short review before submitting')
  }
  if (comment.length > REVIEW_COMMENT_MAX) {
    throw new HttpError(400, `Review must be ${REVIEW_COMMENT_MAX} characters or fewer`)
  }

  return prisma.$transaction(async (tx) => {
    const existing = await tx.productReview.findUnique({ where: { id: input.id } })
    if (!existing) throw new HttpError(404, 'Review not found')
    if (existing.customerId !== input.customerId) {
      throw new HttpError(403, 'You can only edit your own reviews')
    }
    if (existing.status === 'approved') {
      throw new HttpError(409, 'Approved reviews cannot be edited')
    }

    const nextPhotos =
      input.photos !== undefined ? normalizePhotos(input.photos) : normalizePhotos(existing.photos)

    const updated = await tx.productReview.update({
      where: { id: existing.id },
      data: {
        rating,
        comment,
        photos: nextPhotos,
        status: 'pending',
        moderationNotes: '',
        moderatedById: null,
        moderatedAt: null,
      },
      include: {
        order: { select: { number: true, status: true } },
        store: { select: { name: true } },
        product: { select: { id: true, name: true, imageUrl: true, strength: true, unitLabel: true } },
        customer: { select: { id: true, name: true, email: true } },
      },
    })

    await tx.auditLog.create({
      data: {
        actorId: input.customerId,
        storeId: existing.storeId,
        action: 'product_review.update',
        detail: `Customer updated review ${existing.id}`,
        meta: { reviewId: existing.id },
      },
    })

    return mapProductReview(updated)
  })
}

export async function listMyProductReviews(customerId: string, page = 1, limit = 20) {
  const safePage = Math.max(1, page)
  const safeLimit = Math.min(50, Math.max(1, limit))
  const where = { customerId }
  const [total, rows] = await Promise.all([
    prisma.productReview.count({ where }),
    prisma.productReview.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
      include: {
        order: { select: { number: true, status: true } },
        store: { select: { name: true } },
        product: { select: { id: true, name: true, imageUrl: true, strength: true, unitLabel: true } },
      },
    }),
  ])
  return {
    page: safePage,
    limit: safeLimit,
    total,
    items: rows.map(mapProductReview),
  }
}

export async function listPublicProductReviews(productId: string, page = 1, limit = 20) {
  const safePage = Math.max(1, page)
  const safeLimit = Math.min(50, Math.max(1, limit))
  const where = { productId, status: 'approved' as const }
  const [summary, total, rows] = await Promise.all([
    getProductRatingSummary(productId),
    prisma.productReview.count({ where }),
    prisma.productReview.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
      include: {
        customer: { select: { name: true } },
      },
    }),
  ])
  return {
    summary,
    page: safePage,
    limit: safeLimit,
    total,
    items: rows.map((row) => ({
      id: row.id,
      rating: row.rating,
      comment: row.comment,
      photos: normalizePhotos(row.photos),
      customerName: maskCustomerName(row.customer.name),
      verifiedPurchase: true,
      createdAt: row.createdAt.toISOString(),
    })),
  }
}

export async function listAdminProductReviews(input: {
  page?: number
  limit?: number
  status?: string
  rating?: number
  storeId?: string
  q?: string
}) {
  const page = Math.max(1, input.page || 1)
  const limit = Math.min(50, Math.max(1, input.limit || 20))
  const where: Prisma.ProductReviewWhereInput = {}
  if (input.status && ['pending', 'approved', 'rejected'].includes(input.status)) {
    where.status = input.status as ProductReviewStatus
  }
  if (input.rating && input.rating >= 1 && input.rating <= 5) {
    where.rating = Math.trunc(input.rating)
  }
  if (input.storeId) {
    where.storeId = input.storeId
  }
  if (input.q?.trim()) {
    const q = input.q.trim()
    where.OR = [
      { productName: { contains: q, mode: 'insensitive' } },
      { comment: { contains: q, mode: 'insensitive' } },
      { customer: { name: { contains: q, mode: 'insensitive' } } },
      { customer: { email: { contains: q, mode: 'insensitive' } } },
      { order: { number: { contains: q, mode: 'insensitive' } } },
    ]
  }

  const [total, counts, rows] = await Promise.all([
    prisma.productReview.count({ where }),
    prisma.productReview.groupBy({
      by: ['status'],
      where: input.storeId ? { storeId: input.storeId } : undefined,
      _count: { _all: true },
    }),
    prisma.productReview.findMany({
      where,
      orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
      include: {
        order: { select: { number: true, status: true } },
        store: { select: { name: true } },
        product: { select: { id: true, name: true, imageUrl: true, strength: true, unitLabel: true } },
        customer: { select: { id: true, name: true, email: true } },
        moderatedBy: { select: { id: true, name: true } },
      },
    }),
  ])

  const statusCounts = { pending: 0, approved: 0, rejected: 0 }
  for (const c of counts) {
    statusCounts[c.status] = c._count._all
  }

  return {
    page,
    limit,
    total,
    counts: statusCounts,
    items: rows.map(mapProductReview),
  }
}

export async function moderateProductReview(input: {
  id: string
  moderatorId: string
  action: 'approve' | 'reject'
  notes?: string
}) {
  const nextStatus: ProductReviewStatus = input.action === 'approve' ? 'approved' : 'rejected'
  const notes = input.notes?.trim() ?? ''
  if (input.action === 'reject' && !notes) {
    throw new HttpError(400, 'Enter a reason when rejecting a review')
  }

  const updated = await prisma.$transaction(async (tx) => {
    const existing = await tx.productReview.findUnique({ where: { id: input.id } })
    if (!existing) throw new HttpError(404, 'Product review not found')

    const saved = await tx.productReview.update({
      where: { id: existing.id },
      data: {
        status: nextStatus,
        moderationNotes: notes,
        moderatedById: input.moderatorId,
        moderatedAt: new Date(),
      },
      include: {
        order: { select: { number: true, status: true } },
        store: { select: { name: true } },
        product: { select: { id: true, name: true, imageUrl: true, strength: true, unitLabel: true } },
        customer: { select: { id: true, name: true, email: true } },
        moderatedBy: { select: { id: true, name: true } },
      },
    })

    if (saved.productId) {
      await recomputeProductRating(tx, saved.productId)
    }

    await tx.auditLog.create({
      data: {
        actorId: input.moderatorId,
        storeId: saved.storeId,
        action: `product_review.${input.action}`,
        detail: `${input.action === 'approve' ? 'Approved' : 'Rejected'} product review ${saved.id}`,
        meta: { reviewId: saved.id, productId: saved.productId, status: nextStatus },
      },
    })

    return saved
  })

  await notifyCustomer({
    customerId: updated.customerId,
    type: 'product_review_status',
    title: updated.status === 'approved' ? 'Product review approved' : 'Product review needs attention',
    body:
      updated.status === 'approved'
        ? `Your review for ${updated.productName} is now published.`
        : `Your review for ${updated.productName} was not approved.${notes ? ` Reason: ${notes}` : ''}`,
    data: {
      reviewId: updated.id,
      productId: updated.productId,
      status: updated.status,
    },
  })

  await writeAudit({
    actorId: input.moderatorId,
    storeId: updated.storeId,
    action: `product_review.notify`,
    detail: `Notified customer for review ${updated.id} (${updated.status})`,
  }).catch(() => undefined)

  return mapProductReview(updated)
}
