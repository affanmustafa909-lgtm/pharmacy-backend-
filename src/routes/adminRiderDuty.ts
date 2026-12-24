import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { assertStoreAccess } from '../services/permissions.js'
import {
  createDutySchedule,
  getRiderDailyHours,
  updateDutySchedule,
} from '../services/riderDutyShifts.js'
import { destinationCoordsFromAddressJson } from '../services/pickupVerify.js'

export const adminRiderDutyRouter = Router()
adminRiderDutyRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

adminRiderDutyRouter.get('/schedules', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId || '')
    if (!storeId) throw new HttpError(400, 'storeId is required')
    await assertStoreAccess(req.user!, storeId)
    const from = req.query.from ? new Date(String(req.query.from)) : new Date(Date.now() - 7 * 86400000)
    const to = req.query.to ? new Date(String(req.query.to)) : new Date(Date.now() + 14 * 86400000)
    const riderId = req.query.riderId ? String(req.query.riderId) : undefined

    const schedules = await prisma.riderDutySchedule.findMany({
      where: {
        storeId,
        ...(riderId ? { riderId } : {}),
        startsAt: { lte: to },
        endsAt: { gte: from },
      },
      include: {
        rider: { select: { id: true, name: true, phone: true, isOnline: true, onBreak: true } },
      },
      orderBy: { startsAt: 'asc' },
    })
    res.json({
      schedules: schedules.map((s) => ({
        id: s.id,
        storeId: s.storeId,
        riderId: s.riderId,
        riderName: s.rider.name,
        riderPhone: s.rider.phone,
        startsAt: s.startsAt.toISOString(),
        endsAt: s.endsAt.toISOString(),
        notes: s.notes,
        status: s.status,
        online: s.rider.isOnline,
        onBreak: s.rider.onBreak,
      })),
    })
  } catch (error) {
    next(error)
  }
})

adminRiderDutyRouter.post('/schedules', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        riderId: z.string().min(1),
        startsAt: z.string().datetime(),
        endsAt: z.string().datetime(),
        notes: z.string().trim().max(240).optional(),
      })
      .parse(req.body)
    await assertStoreAccess(req.user!, body.storeId)
    const schedule = await createDutySchedule({
      storeId: body.storeId,
      riderId: body.riderId,
      startsAt: new Date(body.startsAt),
      endsAt: new Date(body.endsAt),
      notes: body.notes,
      createdById: req.user!.id,
    })
    res.status(201).json({ schedule })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Invalid schedule') : error)
  }
})

adminRiderDutyRouter.patch('/schedules/:id', async (req, res, next) => {
  try {
    const body = z
      .object({
        startsAt: z.string().datetime().optional(),
        endsAt: z.string().datetime().optional(),
        notes: z.string().trim().max(240).optional(),
        riderId: z.string().trim().min(1).optional(),
        status: z.enum(['scheduled', 'cancelled']).optional(),
      })
      .parse(req.body ?? {})
    const existing = await prisma.riderDutySchedule.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Schedule not found')
    await assertStoreAccess(req.user!, existing.storeId)
    const updated = await updateDutySchedule({
      scheduleId: existing.id,
      storeId: existing.storeId,
      startsAt: body.startsAt ? new Date(body.startsAt) : undefined,
      endsAt: body.endsAt ? new Date(body.endsAt) : undefined,
      notes: body.notes,
      riderId: body.riderId,
      status: body.status,
    })
    res.json({ schedule: updated })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Invalid schedule update') : error)
  }
})

/** Store-scoped daily working-hours rollup (Asia/Karachi). */
adminRiderDutyRouter.get('/hours', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId || '')
    const riderId = String(req.query.riderId || '')
    if (!storeId || !riderId) throw new HttpError(400, 'storeId and riderId are required')
    await assertStoreAccess(req.user!, storeId)

    const rider = await prisma.rider.findFirst({
      where: { id: riderId, storeId },
      select: { id: true, name: true },
    })
    if (!rider) throw new HttpError(404, 'Rider not found for this pharmacy')

    const date = req.query.date ? String(req.query.date) : undefined
    const from = req.query.from ? String(req.query.from) : undefined
    const to = req.query.to ? String(req.query.to) : undefined
    for (const [label, value] of [
      ['date', date],
      ['from', from],
      ['to', to],
    ] as const) {
      if (value && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw new HttpError(400, `${label} must be YYYY-MM-DD`)
      }
    }

    const hours = await getRiderDailyHours({
      riderId: rider.id,
      storeId,
      date,
      from,
      to,
    })
    res.json({ rider, ...hours })
  } catch (error) {
    next(error)
  }
})

adminRiderDutyRouter.get('/active', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId || '')
    if (!storeId) throw new HttpError(400, 'storeId is required')
    await assertStoreAccess(req.user!, storeId)

    const [shifts, riders] = await Promise.all([
      prisma.riderDutyShift.findMany({
        where: { storeId, status: { in: ['active', 'on_break'] } },
        include: {
          rider: { select: { id: true, name: true, phone: true, isOnline: true, onBreak: true, lastLat: true, lastLng: true, lastLocationAt: true } },
          schedule: true,
        },
        orderBy: { startedAt: 'asc' },
      }),
      prisma.rider.findMany({
        where: { storeId, active: true, approvalStatus: 'approved' },
        select: {
          id: true,
          name: true,
          phone: true,
          isOnline: true,
          onBreak: true,
          lastLat: true,
          lastLng: true,
          lastLocationAt: true,
        },
        orderBy: { name: 'asc' },
      }),
    ])

    res.json({
      activeShifts: shifts.map((s) => ({
        id: s.id,
        riderId: s.riderId,
        riderName: s.rider.name,
        status: s.status,
        startedAt: s.startedAt.toISOString(),
        breakStartedAt: s.breakStartedAt?.toISOString() ?? null,
        totalBreakMs: s.totalBreakMs,
        scheduleId: s.scheduleId,
        online: s.rider.isOnline,
        onBreak: s.rider.onBreak,
      })),
      riders: riders.map((r) => ({
        id: r.id,
        name: r.name,
        phone: r.phone,
        online: r.isOnline,
        onBreak: r.onBreak,
        lastLat: r.lastLat,
        lastLng: r.lastLng,
        lastLocationAt: r.lastLocationAt?.toISOString() ?? null,
      })),
    })
  } catch (error) {
    next(error)
  }
})

adminRiderDutyRouter.get('/history', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId || '')
    if (!storeId) throw new HttpError(400, 'storeId is required')
    await assertStoreAccess(req.user!, storeId)
    const riderId = req.query.riderId ? String(req.query.riderId) : undefined
    const from = req.query.from ? new Date(String(req.query.from)) : new Date(Date.now() - 14 * 86400000)
    const to = req.query.to ? new Date(String(req.query.to)) : new Date()

    const shifts = await prisma.riderDutyShift.findMany({
      where: {
        storeId,
        ...(riderId ? { riderId } : {}),
        startedAt: { gte: from, lte: to },
      },
      include: { rider: { select: { id: true, name: true } }, schedule: true },
      orderBy: { startedAt: 'desc' },
      take: 200,
    })
    res.json({
      shifts: shifts.map((s) => {
        const end = s.endedAt ?? new Date()
        let breakMs = s.totalBreakMs
        if (s.status === 'on_break' && s.breakStartedAt) {
          breakMs += Math.max(0, Date.now() - s.breakStartedAt.getTime())
        }
        const workedMs = Math.max(0, end.getTime() - s.startedAt.getTime() - breakMs)
        return {
          id: s.id,
          riderId: s.riderId,
          riderName: s.rider.name,
          status: s.status,
          startedAt: s.startedAt.toISOString(),
          endedAt: s.endedAt?.toISOString() ?? null,
          totalBreakMs: breakMs,
          workedMs,
          scheduleId: s.scheduleId,
        }
      }),
    })
  } catch (error) {
    next(error)
  }
})

/** Route progress for a rider's active deliveries (store-scoped). */
adminRiderDutyRouter.get('/route-progress', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId || '')
    const riderId = String(req.query.riderId || '')
    if (!storeId || !riderId) throw new HttpError(400, 'storeId and riderId are required')
    await assertStoreAccess(req.user!, storeId)

    const rider = await prisma.rider.findFirst({
      where: { id: riderId, storeId },
      select: { id: true, name: true, lastLat: true, lastLng: true, lastLocationAt: true, isOnline: true, onBreak: true },
    })
    if (!rider) throw new HttpError(404, 'Rider not found for this pharmacy')

    const orders = await prisma.order.findMany({
      where: {
        storeId,
        riderId,
        status: { in: ['preparing', 'out_for_delivery'] },
        deliveryType: { not: 'pickup' },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        number: true,
        status: true,
        addressLine: true,
        addressJson: true,
        deliveredAt: true,
        deliveryFailedAt: true,
      },
    })

    res.json({
      rider: {
        id: rider.id,
        name: rider.name,
        online: rider.isOnline,
        onBreak: rider.onBreak,
        lastLat: rider.lastLat,
        lastLng: rider.lastLng,
        lastLocationAt: rider.lastLocationAt?.toISOString() ?? null,
      },
      stops: orders.map((o) => {
        const dest = destinationCoordsFromAddressJson(o.addressJson)
        return {
          orderNumber: o.number,
          status: o.status,
          addressLine: o.addressLine,
          lat: dest.latitude,
          lng: dest.longitude,
          hasCoords: dest.latitude != null && dest.longitude != null,
        }
      }),
    })
  } catch (error) {
    next(error)
  }
})
