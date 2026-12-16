import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { listAdminProductReviews, moderateProductReview } from '../services/productReviews.js'
import { listAdminStoreReviews, removeStoreReviewByAdmin } from '../services/storeReviews.js'
import { assertCanModerateProductReviews, assertStoreAccess, writeAudit } from '../services/permissions.js'

export const adminReviewsRouter = Router()
adminReviewsRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

adminReviewsRouter.get('/', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId || '').trim() || undefined
    if (storeId) {
      await assertStoreAccess(req.user!, storeId, {
        roles: ['OWNER', 'STORE_MANAGER', 'PHARMACIST'],
        requireModerateProductReviews: true,
      })
    } else {
      await assertCanModerateProductReviews(req.user!.id, req.user!.role)
    }
    const result = await listAdminProductReviews({
      page: Number(req.query.page || 1),
      limit: Number(req.query.limit || 20),
      status: String(req.query.status || '').trim() || undefined,
      rating: req.query.rating ? Number(req.query.rating) : undefined,
      storeId,
      q: String(req.query.q || '').trim() || undefined,
    })
    res.json(result)
  } catch (error) {
    next(error)
  }
})

adminReviewsRouter.get('/stores', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId || '').trim() || undefined
    if (storeId) {
      await assertStoreAccess(req.user!, storeId, {
        roles: ['OWNER', 'STORE_MANAGER', 'PHARMACIST'],
        requireModerateProductReviews: true,
      })
    } else {
      await assertCanModerateProductReviews(req.user!.id, req.user!.role)
    }
    const result = await listAdminStoreReviews({
      page: Number(req.query.page || 1),
      limit: Number(req.query.limit || 20),
      rating: req.query.rating ? Number(req.query.rating) : undefined,
      storeId,
      q: String(req.query.q || '').trim() || undefined,
    })
    res.json(result)
  } catch (error) {
    next(error)
  }
})

adminReviewsRouter.delete('/stores/:id', async (req, res, next) => {
  try {
    await assertCanModerateProductReviews(req.user!.id, req.user!.role)
    const result = await removeStoreReviewByAdmin(String(req.params.id))
    await writeAudit({
      actorId: req.user!.id,
      storeId: result.storeId,
      action: 'reviews.store_delete',
      detail: `Removed store review for ${result.orderNumber} (${result.storeName})`,
      meta: { reviewId: result.deletedId, storeRating: result.storeRating },
    }).catch(() => undefined)
    res.json(result)
  } catch (error) {
    next(error)
  }
})

adminReviewsRouter.post('/:id/decision', async (req, res, next) => {
  try {
    await assertCanModerateProductReviews(req.user!.id, req.user!.role)
    const body = z
      .object({
        action: z.enum(['approve', 'reject']),
        notes: z.string().trim().max(1000).optional(),
      })
      .parse(req.body)
    const review = await moderateProductReview({
      id: String(req.params.id),
      moderatorId: req.user!.id,
      action: body.action,
      notes: body.notes,
    })
    res.json({ review })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check decision') : error)
  }
})
