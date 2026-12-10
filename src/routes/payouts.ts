import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import type { AuthUser } from '../lib/auth.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { accessibleStoreIds } from '../services/permissions.js'
import { notifyRiderInbox } from '../services/notifications.js'

export const payoutsRouter = Router()
payoutsRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

const round2 = (value: number) => Math.round(value * 100) / 100
const bad = (error: unknown) =>
  error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the values') : error

async function storeScope(user: AuthUser | undefined) {
  const allowed = await accessibleStoreIds(user!)
  return allowed ? { storeId: { in: allowed } } : {}
}

/** Earnings ledger with optional filters: status, date (settlement day) and rider. */
payoutsRouter.get('/', async (req, res, next) => {
  try {
    const q = z
      .object({
        status: z.enum(['pending', 'approved', 'rejected']).optional(),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        riderId: z.string().optional(),
      })
      .parse(req.query)
    const rows = await prisma.riderEarning.findMany({
      where: {
        ...(await storeScope(req.user)),
        ...(q.status ? { status: q.status } : {}),
        ...(q.date ? { settleDate: q.date } : {}),
        ...(q.riderId ? { riderId: q.riderId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 300,
    })
    const riders = await prisma.rider.findMany({
      where: { id: { in: [...new Set(rows.map((row) => row.riderId))] } },
      select: { id: true, name: true },
    })
    const names = new Map(riders.map((rider) => [rider.id, rider.name]))

    // Daily settlement view: one line per rider per day
    const days = new Map<string, { settleDate: string; riderId: string; riderName: string; deliveries: number; pending: number; approved: number; rejected: number }>()
    for (const row of rows) {
      const key = `${row.settleDate}|${row.riderId}`
      const day =
        days.get(key) ??
        { settleDate: row.settleDate, riderId: row.riderId, riderName: names.get(row.riderId) ?? 'Rider', deliveries: 0, pending: 0, approved: 0, rejected: 0 }
      day.deliveries += 1
      day[row.status as 'pending' | 'approved' | 'rejected'] = round2(day[row.status as 'pending' | 'approved' | 'rejected'] + Number(row.commission))
      days.set(key, day)
    }

    res.json({
      earnings: rows.map((row) => ({
        id: row.id,
        orderNumber: row.orderNumber,
        riderId: row.riderId,
        riderName: names.get(row.riderId) ?? 'Rider',
        deliveryFee: Number(row.deliveryFee),
        commission: Number(row.commission),
        status: row.status,
        settleDate: row.settleDate,
        decisionNote: row.decisionNote,
        createdAt: row.createdAt.toISOString(),
      })),
      daily: [...days.values()].sort((a, b) => b.settleDate.localeCompare(a.settleDate)),
      totals: {
        pending: round2(rows.filter((row) => row.status === 'pending').reduce((sum, row) => sum + Number(row.commission), 0)),
        approved: round2(rows.filter((row) => row.status === 'approved').reduce((sum, row) => sum + Number(row.commission), 0)),
        rejected: round2(rows.filter((row) => row.status === 'rejected').reduce((sum, row) => sum + Number(row.commission), 0)),
      },
    })
  } catch (error) {
    next(bad(error))
  }
})

const decisionSchema = z.object({
  ids: z.array(z.string().min(1)).min(1, 'Select at least one earning').max(500),
  decision: z.enum(['approved', 'rejected']),
  note: z.string().trim().max(240).default(''),
})

/** Approves or rejects pending earnings. A rejection must explain why. */
payoutsRouter.post('/decision', async (req, res, next) => {
  try {
    const body = decisionSchema.parse(req.body)
    if (body.decision === 'rejected' && !body.note) {
      throw new HttpError(400, 'Add a short reason when rejecting an earning')
    }
    const scope = await storeScope(req.user)
    const rows = await prisma.riderEarning.findMany({
      where: { id: { in: body.ids }, status: 'pending', ...scope },
    })
    if (!rows.length) throw new HttpError(409, 'No pending earnings were found for this selection')

    await prisma.riderEarning.updateMany({
      where: { id: { in: rows.map((row) => row.id) } },
      data: {
        status: body.decision,
        decisionNote: body.note,
        decidedAt: new Date(),
        decidedBy: req.user!.name,
      },
    })

    // Tell each rider once, with the total of what was decided for them
    const perRider = new Map<string, number>()
    for (const row of rows) {
      perRider.set(row.riderId, round2((perRider.get(row.riderId) ?? 0) + Number(row.commission)))
    }
    for (const [riderId, amount] of perRider) {
      const rider = await prisma.rider.findUnique({ where: { id: riderId } })
      if (!rider) continue
      await notifyRiderInbox({
        riderId,
        userId: rider.userId,
        type: 'payout',
        title: body.decision === 'approved' ? 'Earnings approved' : 'Earnings rejected',
        body:
          body.decision === 'approved'
            ? `$${amount.toFixed(2)} of your delivery earnings was approved.`
            : `$${amount.toFixed(2)} of your delivery earnings was rejected: ${body.note}`,
        data: { kind: 'payout', decision: body.decision },
      }).catch(() => undefined)
    }
    res.json({ updated: rows.length })
  } catch (error) {
    next(bad(error))
  }
})
