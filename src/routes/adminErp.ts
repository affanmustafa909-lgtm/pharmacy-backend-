import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { writeAudit } from '../services/permissions.js'

export const adminErpRouter = Router()
adminErpRouter.use(requireAuth, requireRole('ADMIN'))

adminErpRouter.get('/', async (_req, res, next) => {
  try {
    const [stores, subs] = await Promise.all([
      prisma.store.findMany({ select: { id: true, name: true, city: true }, orderBy: { name: 'asc' } }),
      prisma.storeSubscription.findMany({ orderBy: { createdAt: 'desc' } }),
    ])
    res.json({ stores, subs })
  } catch (error) { next(error) }
})

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const schema = z.object({
  storeId: z.string().min(1),
  plan: z.enum(['Free', 'Basic', 'Pro']),
  price: z.number().int().min(0),
  startDate: day,
  endDate: day,
  maxStaff: z.number().int().min(1),
  notes: z.string().max(300).default(''),
})

adminErpRouter.post('/', async (req, res, next) => {
  try {
    const body = schema.parse(req.body)
    const startDate = new Date(body.startDate)
    const endDate = new Date(body.endDate)
    if (!(endDate > startDate)) throw new HttpError(400, 'End date must be after start date')
    const price = body.plan === 'Free' ? 0 : body.price
    const item = await prisma.storeSubscription.create({ data: { ...body, price, startDate, endDate, paid: price === 0 } })
    await writeAudit({ actorId: req.user!.id, action: 'erp_subscription.create', detail: body.plan, meta: { storeId: body.storeId } })
    res.status(201).json({ item })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, `Check ${error.issues[0]?.path.join('.')}`) : error)
  }
})

adminErpRouter.post('/:id/paid', async (req, res, next) => {
  try {
    await prisma.storeSubscription.update({ where: { id: String(req.params.id) }, data: { paid: true } })
    await writeAudit({ actorId: req.user!.id, action: 'erp_subscription.paid', detail: 'Marked paid', meta: { id: String(req.params.id) } })
    res.json({ ok: true })
  } catch (error) { next(error) }
})
