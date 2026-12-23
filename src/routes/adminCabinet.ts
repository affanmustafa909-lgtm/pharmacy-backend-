import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { notifyCustomer } from '../services/notifications.js'
import { writeAudit } from '../services/permissions.js'

export const adminCabinetRouter = Router()
adminCabinetRouter.use(requireAuth, requireRole('ADMIN'))

adminCabinetRouter.get('/', async (req, res, next) => {
  try {
    const rows = await prisma.customerMedication.findMany({
      where: { active: true },
      include: {
        customer: { select: { name: true, email: true } },
        familyMember: { select: { displayName: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 500,
    })
    await writeAudit({ actorId: req.user!.id, action: 'cabinet.admin_view', detail: 'Admin viewed medicine cabinet', meta: {} })
    res.json({ items: rows })
  } catch (error) {
    next(error)
  }
})

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable()
const schema = z.object({
  reason: z.string().trim().min(3).max(300),
  dosage: z.string().trim().max(60),
  instructions: z.string().trim().max(200),
  purpose: z.string().trim().max(120),
  prescriber: z.string().trim().max(100),
  notes: z.string().trim().max(500),
  quantityUnit: z.string().trim().min(1).max(30),
  remainingQuantity: z.number().min(0),
  dailyUsage: z.number().positive(),
  lowStockThreshold: z.number().min(0),
  expiryDate: date,
  startDate: date,
  endDate: date,
})

adminCabinetRouter.patch('/:id', async (req, res, next) => {
  try {
    const { reason, expiryDate, startDate, endDate, ...rest } = schema.parse(req.body)
    const old = await prisma.customerMedication.findUnique({ where: { id: String(req.params.id) } })
    if (!old || !old.active) throw new HttpError(404, 'Medicine not found')
    const data = {
      ...rest,
      expiryDate: expiryDate ? new Date(expiryDate) : null,
      startDate: startDate ? new Date(startDate) : null,
      endDate: endDate ? new Date(endDate) : null,
    }
    const changes: Record<string, { from: string; to: string }> = {}
    for (const [key, to] of Object.entries(data)) {
      const from = old[key as keyof typeof data]
      if (String(from) !== String(to)) changes[key] = { from: String(from), to: String(to) }
    }
    if (!Object.keys(changes).length) throw new HttpError(400, 'Nothing changed')
    await prisma.customerMedication.update({ where: { id: old.id }, data })
    await writeAudit({ actorId: req.user!.id, action: 'cabinet.admin_update', detail: reason, meta: { medicationId: old.id, changes } })
    await notifyCustomer({
      customerId: old.customerId,
      type: 'cabinet_updated',
      title: 'Medicine details updated',
      body: 'Hera support updated a medicine in your cabinet. Please review it.',
      data: { kind: 'cabinet_updated', medicationId: old.id },
    })
    res.json({ ok: true })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, `Check ${error.issues[0]?.path.join(".")}: ${error.issues[0]?.message}`) : error)
  }
})
