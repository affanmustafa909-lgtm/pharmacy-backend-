import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { assertCanVerifyMedicines } from '../services/permissions.js'
import {
  createScannerAssistance,
  updateScannerAssistance,
} from '../services/scannerAdminService.js'

export const scannerAssistanceCustomerRouter = Router()
scannerAssistanceCustomerRouter.use(requireAuth, requireRole('CUSTOMER'))

scannerAssistanceCustomerRouter.post('/', async (req, res, next) => {
  try {
    const body = z
      .object({
        question: z.string().trim().min(3).max(2000),
        context: z.string().trim().max(2000).optional(),
        storeId: z.string().trim().min(1).optional(),
        productId: z.string().trim().min(1).optional(),
        medicineId: z.string().trim().min(1).optional(),
        pendingMedicineId: z.string().trim().min(1).optional(),
        scanHistoryId: z.string().trim().min(1).optional(),
      })
      .parse(req.body)
    const result = await createScannerAssistance({
      customerId: req.user!.id,
      ...body,
    })
    res.status(201).json(result)
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check request') : error)
  }
})

scannerAssistanceCustomerRouter.get('/mine', async (req, res, next) => {
  try {
    const items = await prisma.scannerAssistanceRequest.findMany({
      where: { customerId: req.user!.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })
    res.json({ items })
  } catch (error) {
    next(error)
  }
})

export const scannerAssistanceAdminRouter = Router()
scannerAssistanceAdminRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

scannerAssistanceAdminRouter.get('/', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const page = Math.max(1, Number(req.query.page || 1) || 1)
    const limit = Math.min(50, Math.max(1, Number(req.query.limit || 20) || 20))
    const status = String(req.query.status || '').trim()
    const q = String(req.query.q || '').trim()
    const where: Record<string, unknown> = {}
    if (status) {
      where.status = status as
        | 'open'
        | 'assigned'
        | 'in_progress'
        | 'waiting_customer'
        | 'resolved'
        | 'closed'
    }
    if (q) {
      where.OR = [
        { reason: { contains: q, mode: 'insensitive' } },
        { notes: { contains: q, mode: 'insensitive' } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
        { medicine: { canonicalName: { contains: q, mode: 'insensitive' } } },
        { pendingMedicine: { nameHint: { contains: q, mode: 'insensitive' } } },
      ]
    }
    const [total, items] = await Promise.all([
      prisma.scannerAssistanceRequest.count({ where }),
      prisma.scannerAssistanceRequest.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          customer: { select: { id: true, name: true, email: true } },
          medicine: true,
          pendingMedicine: true,
          assignedTo: { select: { id: true, name: true } },
        },
      }),
    ])
    res.json({ page, limit, total, items })
  } catch (error) {
    next(error)
  }
})

scannerAssistanceAdminRouter.post('/:id/status', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const body = z
      .object({
        status: z.enum(['assigned', 'in_progress', 'waiting_customer', 'resolved', 'closed']),
        notes: z.string().trim().max(2000).optional(),
        assignToSelf: z.boolean().optional(),
      })
      .parse(req.body)
    const item = await updateScannerAssistance({
      id: String(req.params.id),
      actorId: req.user!.id,
      status: body.status,
      notes: body.notes,
      assignToSelf: body.assignToSelf ?? body.status === 'assigned',
    })
    res.json({ item })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check status') : error)
  }
})
