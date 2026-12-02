import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { REVIEW_COMMENT_MAX, listMyStoreReviews, submitStoreReview } from '../services/storeReviews.js'

const submitSchema = z.object({
  rating: z
    .number({ invalid_type_error: 'Rating must be a number' })
    .int('Rating must be a whole number')
    .min(1, 'Rating must be between 1 and 5')
    .max(5, 'Rating must be between 1 and 5'),
  comment: z
    .string({ required_error: 'Write a review' })
    .trim()
    .min(1, 'Write a review')
    .max(REVIEW_COMMENT_MAX, `Review must be ${REVIEW_COMMENT_MAX} characters or fewer`),
})

export const reviewsRouter = Router()
reviewsRouter.use(requireAuth, requireRole('CUSTOMER'))

reviewsRouter.get('/mine', async (req, res, next) => {
  try {
    const reviews = await listMyStoreReviews(req.user!.id)
    res.json({ reviews })
  } catch (error) {
    next(error)
  }
})

reviewsRouter.post('/orders/:number', async (req, res, next) => {
  try {
    const body = submitSchema.parse(req.body)
    const result = await submitStoreReview({
      customerId: req.user!.id,
      orderNumber: req.params.number,
      rating: body.rating,
      comment: body.comment,
    })
    res.status(201).json(result)
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the review details') : error)
  }
})
