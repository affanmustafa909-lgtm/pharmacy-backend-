import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { assertCanVerifyMedicines } from '../services/permissions.js'
import {
  createMedicineInfoReport,
  decideMedicineInfoReport,
} from '../services/scannerAdminService.js'

export const medicineReportsCustomerRouter = Router()
medicineReportsCustomerRouter.use(requireAuth, requireRole('CUSTOMER'))

medicineReportsCustomerRouter.post('/', async (req, res, next) => {
  try {
    const body = z
      .object({
        category: z.string().trim().min(1).max(80),
        description: z.string().trim().min(5).max(2000),
        productId: z.string().trim().min(1).optional(),
        medicineId: z.string().trim().min(1).optional(),
        pendingMedicineId: z.string().trim().min(1).optional(),
        scanHistoryId: z.string().trim().min(1).optional(),
      })
      .parse(req.body)
    const report = await createMedicineInfoReport({
      customerId: req.user!.id,
      ...body,
    })
    res.status(201).json({ report })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check report') : error)
  }
})

medicineReportsCustomerRouter.get('/mine', async (req, res, next) => {
  try {
    const items = await prisma.medicineInfoReport.findMany({
      where: { customerId: req.user!.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })
    res.json({ items })
  } catch (error) {
    next(error)
  }
})

export const medicineReportsAdminRouter = Router()
medicineReportsAdminRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

medicineReportsAdminRouter.get('/', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const page = Math.max(1, Number(req.query.page || 1) || 1)
    const limit = Math.min(50, Math.max(1, Number(req.query.limit || 20) || 20))
    const status = String(req.query.status || '').trim()
    const q = String(req.query.q || '').trim()
    const where: Record<string, unknown> = {}
    if (status) {
      where.status = status as 'open' | 'investigating' | 'resolved' | 'rejected' | 'needs_information'
    }
    if (q) {
      where.OR = [
        { category: { contains: q, mode: 'insensitive' } },
        { details: { contains: q, mode: 'insensitive' } },
        { customer: { name: { contains: q, mode: 'insensitive' } } },
        { medicine: { canonicalName: { contains: q, mode: 'insensitive' } } },
        { pendingMedicine: { nameHint: { contains: q, mode: 'insensitive' } } },
      ]
    }
    const [total, items] = await Promise.all([
      prisma.medicineInfoReport.count({ where }),
      prisma.medicineInfoReport.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          customer: { select: { id: true, name: true, email: true } },
          medicine: true,
          pendingMedicine: true,
          reviewer: { select: { id: true, name: true } },
        },
      }),
    ])
    res.json({ page, limit, total, items })
  } catch (error) {
    next(error)
  }
})

medicineReportsAdminRouter.post('/:id/decision', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const body = z
      .object({
        action: z.enum(['investigate', 'resolve', 'reject', 'needs_information']),
        notes: z.string().trim().max(2000).optional(),
      })
      .parse(req.body)
    const item = await decideMedicineInfoReport({
      id: String(req.params.id),
      reviewerId: req.user!.id,
      action: body.action,
      notes: body.notes,
    })
    res.json({ item })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check decision') : error)
  }
})
