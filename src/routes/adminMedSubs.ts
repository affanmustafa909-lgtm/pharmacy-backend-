import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { notifyCustomer } from '../services/notifications.js'
import { writeAudit } from '../services/permissions.js'
import { cancelSubscription, pauseSubscription, resumeSubscription } from '../services/subscriptions.js'

export const adminMedSubsRouter = Router()
adminMedSubsRouter.use(requireAuth, requireRole('ADMIN'))

adminMedSubsRouter.get('/', async (_req, res, next) => {
  try {
    const items = await prisma.medicineSubscription.findMany({
      include: {
        customer: { select: { name: true, email: true, phone: true } },
        address: { select: { line: true, city: true } },
        items: { include: { product: { select: { name: true, price: true } } } },
        refills: { orderBy: { createdAt: 'desc' }, take: 5 },
      },
      orderBy: { createdAt: 'desc' },
      take: 300,
    })
    res.json({ items })
  } catch (error) {
    next(error)
  }
})

const actions = { pause: pauseSubscription, resume: resumeSubscription, cancel: cancelSubscription }

adminMedSubsRouter.post('/:id/:action', async (req, res, next) => {
  try {
    const action = z.enum(['pause', 'resume', 'cancel']).parse(req.params.action)
    const reason = String(req.body?.reason || '').trim().slice(0, 300)
    if (!reason) throw new HttpError(400, 'Reason is required')
    const sub = await prisma.medicineSubscription.findUnique({ where: { id: String(req.params.id) } })
    if (!sub) throw new HttpError(404, 'Subscription not found')
    await actions[action](sub.customerId, sub.id)
    await writeAudit({ actorId: req.user!.id, action: `subscription.admin_${action}`, detail: reason, meta: { subscriptionId: sub.id } })
    await notifyCustomer({
      customerId: sub.customerId,
      type: 'subscription_updated',
      title: 'Subscription updated',
      body: 'Hera support updated your medicine subscription. Please review it.',
      data: { kind: 'subscription_updated', subscriptionId: sub.id },
    })
    res.json({ ok: true })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Unknown action') : error)
  }
})
