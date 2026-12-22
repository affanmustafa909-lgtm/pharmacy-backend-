import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import {
  approveRefill,
  cancelSubscription,
  completeRefill,
  createSubscription,
  getRefill,
  getSubscription,
  listPendingRefills,
  listSubscriptionRefills,
  listSubscriptions,
  searchSubscriptionMedicines,
  pauseSubscription,
  rejectRefill,
  resumeSubscription,
  updateSubscription,
} from '../services/subscriptions.js'

const itemsSchema = z
  .array(
    z.object({
      productId: z.string().min(1),
      quantity: z.number().int().positive(),
    }),
  )
  .min(1)
  .max(20)

const createSchema = z.object({
  name: z.string().trim().max(80).optional(),
  frequency: z.enum(['weekly', 'monthly']),
  addressId: z.string().min(1),
  nextRefillAt: z.string().min(1).optional(),
  items: itemsSchema,
})

const updateSchema = z.object({
  name: z.string().trim().max(80).optional(),
  frequency: z.enum(['weekly', 'monthly']).optional(),
  addressId: z.string().min(1).optional(),
  nextRefillAt: z.string().min(1).optional(),
  items: itemsSchema.optional(),
})

function routeId(value: string | string[] | undefined) {
  const id = Array.isArray(value) ? value[0] : value
  if (!id) throw new HttpError(400, 'Missing subscription id')
  return id
}

export const subscriptionRouter = Router()
subscriptionRouter.use(requireAuth, requireRole('CUSTOMER'))

subscriptionRouter.get('/', async (req, res, next) => {
  try {
    res.json({ subscriptions: await listSubscriptions(req.user!.id) })
  } catch (error) {
    next(error)
  }
})

subscriptionRouter.get('/medicines', async (req, res, next) => {
  try {
    const q = String(req.query.q ?? '').trim()
    res.json({ medicines: await searchSubscriptionMedicines(q) })
  } catch (error) {
    next(error)
  }
})

subscriptionRouter.get('/refills/pending', async (req, res, next) => {
  try {
    res.json({ refills: await listPendingRefills(req.user!.id) })
  } catch (error) {
    next(error)
  }
})

subscriptionRouter.get('/refills/:id', async (req, res, next) => {
  try {
    res.json(await getRefill(req.user!.id, routeId(req.params.id)))
  } catch (error) {
    next(error)
  }
})

subscriptionRouter.post('/refills/:id/approve', async (req, res, next) => {
  try {
    res.json(await approveRefill(req.user!.id, routeId(req.params.id)))
  } catch (error) {
    next(error)
  }
})

subscriptionRouter.post('/refills/:id/reject', async (req, res, next) => {
  try {
    res.json(await rejectRefill(req.user!.id, routeId(req.params.id)))
  } catch (error) {
    next(error)
  }
})

subscriptionRouter.post('/refills/:id/complete', async (req, res, next) => {
  try {
    const body = z
      .object({
        orderNumber: z.string().trim().max(40).optional(),
        checkoutGroupId: z.string().trim().max(80).optional(),
      })
      .parse(req.body ?? {})
    res.json(
      await completeRefill({
        customerId: req.user!.id,
        id: routeId(req.params.id),
        orderNumber: body.orderNumber,
        checkoutGroupId: body.checkoutGroupId,
      }),
    )
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the refill') : error)
  }
})

subscriptionRouter.post('/', async (req, res, next) => {
  try {
    const body = createSchema.parse(req.body)
    res.status(201).json(await createSubscription({ customerId: req.user!.id, ...body }))
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the subscription') : error)
  }
})

subscriptionRouter.get('/:id', async (req, res, next) => {
  try {
    res.json(await getSubscription(req.user!.id, routeId(req.params.id)))
  } catch (error) {
    next(error)
  }
})

subscriptionRouter.patch('/:id', async (req, res, next) => {
  try {
    const body = updateSchema.parse(req.body)
    res.json(await updateSubscription({ customerId: req.user!.id, id: routeId(req.params.id), ...body }))
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the subscription') : error)
  }
})

subscriptionRouter.get('/:id/refills', async (req, res, next) => {
  try {
    res.json({ refills: await listSubscriptionRefills(req.user!.id, routeId(req.params.id)) })
  } catch (error) {
    next(error)
  }
})

subscriptionRouter.post('/:id/pause', async (req, res, next) => {
  try {
    res.json(await pauseSubscription(req.user!.id, routeId(req.params.id)))
  } catch (error) {
    next(error)
  }
})

subscriptionRouter.post('/:id/resume', async (req, res, next) => {
  try {
    res.json(await resumeSubscription(req.user!.id, routeId(req.params.id)))
  } catch (error) {
    next(error)
  }
})

subscriptionRouter.post('/:id/cancel', async (req, res, next) => {
  try {
    res.json(await cancelSubscription(req.user!.id, routeId(req.params.id)))
  } catch (error) {
    next(error)
  }
})
