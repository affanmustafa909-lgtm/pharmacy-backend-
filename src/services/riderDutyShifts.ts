import type { RiderDutyShift, RiderDutySchedule } from '@prisma/client'
import { Prisma } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import {
  pakistanDateKey,
  pakistanDayEndUtc,
  pakistanDayStartUtc,
  rollupDailyWorkingHours,
  summarizeHoursForDate,
  type ShiftHoursInput,
  RIDER_HOURS_TIMEZONE,
} from './riderWorkingHours.js'

function isUniqueViolation(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
  )
}

function toHoursInput(
  shift: RiderDutyShift & { breaks?: Array<{ startedAt: Date; endedAt: Date | null }> },
): ShiftHoursInput {
  return {
    id: shift.id,
    startedAt: shift.startedAt,
    endedAt: shift.endedAt,
    totalBreakMs: shift.totalBreakMs,
    breakStartedAt: shift.breakStartedAt,
    status: shift.status,
    breaks: shift.breaks,
  }
}

export type ShiftView = {
  id: string
  storeId: string
  riderId: string
  scheduleId: string | null
  status: string
  startedAt: string
  endedAt: string | null
  breakStartedAt: string | null
  totalBreakMs: number
  workedMs: number
  onBreak: boolean
  schedule: null | {
    id: string
    startsAt: string
    endsAt: string
    notes: string
  }
}

function serializeShift(
  shift: RiderDutyShift & {
    schedule?: RiderDutySchedule | null
  },
  now = new Date(),
): ShiftView {
  let totalBreakMs = shift.totalBreakMs
  if (shift.status === 'on_break' && shift.breakStartedAt) {
    totalBreakMs += Math.max(0, now.getTime() - shift.breakStartedAt.getTime())
  }
  const endMs = (shift.endedAt ?? now).getTime()
  const workedMs = Math.max(0, endMs - shift.startedAt.getTime() - totalBreakMs)
  return {
    id: shift.id,
    storeId: shift.storeId,
    riderId: shift.riderId,
    scheduleId: shift.scheduleId,
    status: shift.status,
    startedAt: shift.startedAt.toISOString(),
    endedAt: shift.endedAt?.toISOString() ?? null,
    breakStartedAt: shift.breakStartedAt?.toISOString() ?? null,
    totalBreakMs,
    workedMs,
    onBreak: shift.status === 'on_break',
    schedule: shift.schedule
      ? {
          id: shift.schedule.id,
          startsAt: shift.schedule.startsAt.toISOString(),
          endsAt: shift.schedule.endsAt.toISOString(),
          notes: shift.schedule.notes,
        }
      : null,
  }
}

export async function getOpenDutyShift(riderId: string) {
  return prisma.riderDutyShift.findFirst({
    where: { riderId, status: { in: ['active', 'on_break'] } },
    include: { schedule: true },
    orderBy: { startedAt: 'desc' },
  })
}

export async function riderHasOpenDutyShift(riderId: string) {
  const open = await getOpenDutyShift(riderId)
  return Boolean(open && open.status === 'active')
}

export async function getRiderDutyStatus(riderId: string) {
  const open = await getOpenDutyShift(riderId)
  // Hide schedules already consumed by a started/completed shift (no new enum required).
  const upcoming = await prisma.riderDutySchedule.findMany({
    where: {
      riderId,
      status: 'scheduled',
      endsAt: { gte: new Date() },
      shifts: { none: {} },
    },
    orderBy: { startsAt: 'asc' },
    take: 10,
  })
  return {
    current: open ? serializeShift(open) : null,
    upcoming: upcoming.map((s) => ({
      id: s.id,
      storeId: s.storeId,
      startsAt: s.startsAt.toISOString(),
      endsAt: s.endsAt.toISOString(),
      notes: s.notes,
      status: s.status,
    })),
  }
}

export async function startDutyShift(input: {
  riderId: string
  storeId: string
  scheduleId?: string | null
}) {
  const existing = await getOpenDutyShift(input.riderId)
  if (existing) {
    throw new HttpError(409, 'You already have an active shift. End it before starting another.', 'SHIFT_ACTIVE')
  }

  let scheduleId: string | null = input.scheduleId ?? null
  if (scheduleId) {
    const schedule = await prisma.riderDutySchedule.findFirst({
      where: { id: scheduleId, riderId: input.riderId, storeId: input.storeId, status: 'scheduled' },
    })
    if (!schedule) throw new HttpError(404, 'Scheduled shift not found')
    const now = Date.now()
    // Allow start up to 60m early / until schedule end
    if (now > schedule.endsAt.getTime()) {
      throw new HttpError(400, 'This scheduled shift has already ended')
    }
    if (now + 60 * 60 * 1000 < schedule.startsAt.getTime()) {
      throw new HttpError(400, 'Too early to start this scheduled shift')
    }
  } else {
    // Prefer matching open schedule window if one exists
    const window = await prisma.riderDutySchedule.findFirst({
      where: {
        riderId: input.riderId,
        storeId: input.storeId,
        status: 'scheduled',
        startsAt: { lte: new Date(Date.now() + 60 * 60 * 1000) },
        endsAt: { gte: new Date() },
      },
      orderBy: { startsAt: 'asc' },
    })
    scheduleId = window?.id ?? null
  }

  try {
    const created = await prisma.$transaction(async (tx) => {
      // Re-check inside the transaction to shrink the race window before the
      // partial unique index rejects a concurrent insert.
      const openInside = await tx.riderDutyShift.findFirst({
        where: { riderId: input.riderId, status: { in: ['active', 'on_break'] } },
        select: { id: true },
      })
      if (openInside) {
        throw new HttpError(409, 'You already have an active shift. End it before starting another.', 'SHIFT_ACTIVE')
      }

      const shift = await tx.riderDutyShift.create({
        data: {
          riderId: input.riderId,
          storeId: input.storeId,
          scheduleId,
          status: 'active',
          startedAt: new Date(),
        },
        include: { schedule: true },
      })
      await tx.rider.update({
        where: { id: input.riderId },
        data: { isOnline: true, onBreak: false },
      })
      return shift
    })

    return serializeShift(created)
  } catch (error) {
    if (error instanceof HttpError) throw error
    if (isUniqueViolation(error)) {
      throw new HttpError(409, 'You already have an active shift. End it before starting another.', 'SHIFT_ACTIVE')
    }
    throw error
  }
}

export async function startDutyBreak(riderId: string) {
  const open = await getOpenDutyShift(riderId)
  if (!open) throw new HttpError(400, 'Start a shift before taking a break', 'NO_ACTIVE_SHIFT')
  if (open.status === 'on_break') throw new HttpError(409, 'Break already in progress', 'BREAK_ACTIVE')

  const now = new Date()
  const updated = await prisma.$transaction(async (tx) => {
    await tx.riderDutyBreak.create({
      data: { shiftId: open.id, startedAt: now },
    })
    const shift = await tx.riderDutyShift.update({
      where: { id: open.id },
      data: { status: 'on_break', breakStartedAt: now },
      include: { schedule: true },
    })
    await tx.rider.update({
      where: { id: riderId },
      data: { isOnline: true, onBreak: true },
    })
    return shift
  })
  return serializeShift(updated, now)
}

export async function endDutyBreak(riderId: string) {
  const open = await getOpenDutyShift(riderId)
  if (!open) throw new HttpError(400, 'No active shift', 'NO_ACTIVE_SHIFT')
  if (open.status !== 'on_break' || !open.breakStartedAt) {
    throw new HttpError(400, 'You are not on break', 'NOT_ON_BREAK')
  }
  const now = new Date()
  const addMs = Math.max(0, now.getTime() - open.breakStartedAt.getTime())
  const updated = await prisma.$transaction(async (tx) => {
    await tx.riderDutyBreak.updateMany({
      where: { shiftId: open.id, endedAt: null },
      data: { endedAt: now },
    })
    const shift = await tx.riderDutyShift.update({
      where: { id: open.id },
      data: {
        status: 'active',
        breakStartedAt: null,
        totalBreakMs: open.totalBreakMs + addMs,
      },
      include: { schedule: true },
    })
    await tx.rider.update({
      where: { id: riderId },
      data: { isOnline: true, onBreak: false },
    })
    return shift
  })
  return serializeShift(updated, now)
}

export async function endDutyShift(riderId: string) {
  const open = await getOpenDutyShift(riderId)
  if (!open) throw new HttpError(400, 'No active shift to end', 'NO_ACTIVE_SHIFT')

  const now = new Date()
  let totalBreakMs = open.totalBreakMs
  if (open.status === 'on_break' && open.breakStartedAt) {
    totalBreakMs += Math.max(0, now.getTime() - open.breakStartedAt.getTime())
  }

  const updated = await prisma.$transaction(async (tx) => {
    if (open.status === 'on_break') {
      await tx.riderDutyBreak.updateMany({
        where: { shiftId: open.id, endedAt: null },
        data: { endedAt: now },
      })
    }
    const shift = await tx.riderDutyShift.update({
      where: { id: open.id },
      data: {
        status: 'completed',
        endedAt: now,
        breakStartedAt: null,
        totalBreakMs,
      },
      include: { schedule: true },
    })
    await tx.rider.update({
      where: { id: riderId },
      data: { isOnline: false, onBreak: false },
    })
    return shift
  })
  return serializeShift(updated, now)
}

export async function listRiderDutyHistory(riderId: string, take = 30) {
  const rows = await prisma.riderDutyShift.findMany({
    where: { riderId },
    include: { schedule: true },
    orderBy: { startedAt: 'desc' },
    take: Math.min(100, Math.max(1, take)),
  })
  return rows.map((r) => serializeShift(r))
}

export async function createDutySchedule(input: {
  storeId: string
  riderId: string
  startsAt: Date
  endsAt: Date
  notes?: string
  createdById?: string | null
}) {
  if (input.endsAt.getTime() <= input.startsAt.getTime()) {
    throw new HttpError(400, 'Schedule end must be after start')
  }
  const rider = await prisma.rider.findFirst({
    where: { id: input.riderId, storeId: input.storeId, active: true, approvalStatus: 'approved' },
  })
  if (!rider) throw new HttpError(404, 'Approved rider not found for this pharmacy')

  const overlap = await prisma.riderDutySchedule.findFirst({
    where: {
      riderId: input.riderId,
      status: 'scheduled',
      startsAt: { lt: input.endsAt },
      endsAt: { gt: input.startsAt },
    },
  })
  if (overlap) throw new HttpError(409, 'Rider already has an overlapping scheduled shift')

  return prisma.riderDutySchedule.create({
    data: {
      storeId: input.storeId,
      riderId: input.riderId,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      notes: input.notes?.trim() || '',
      createdById: input.createdById ?? null,
    },
  })
}

export async function updateDutySchedule(input: {
  scheduleId: string
  storeId: string
  startsAt?: Date
  endsAt?: Date
  notes?: string
  riderId?: string
  status?: 'scheduled' | 'cancelled'
}) {
  const existing = await prisma.riderDutySchedule.findFirst({
    where: { id: input.scheduleId, storeId: input.storeId },
    include: {
      shifts: {
        select: { id: true, status: true },
        take: 5,
      },
    },
  })
  if (!existing) throw new HttpError(404, 'Schedule not found')

  if (existing.status === 'cancelled' && input.status !== 'cancelled') {
    throw new HttpError(400, 'Cancelled schedules cannot be reactivated')
  }
  if (existing.status === 'cancelled' && input.status === 'cancelled') {
    return existing
  }

  const hasShifts = existing.shifts.length > 0
  const hasActiveShift = existing.shifts.some((s) => s.status === 'active' || s.status === 'on_break')
  if (hasActiveShift) {
    throw new HttpError(409, 'Cannot edit a schedule linked to an active shift', 'SCHEDULE_ACTIVE')
  }
  if (hasShifts && input.status !== 'cancelled') {
    throw new HttpError(
      409,
      'Cannot edit a schedule that already has a started or completed shift',
      'SCHEDULE_CONSUMED',
    )
  }

  if (input.status === 'cancelled') {
    return prisma.riderDutySchedule.update({
      where: { id: existing.id },
      data: { status: 'cancelled' },
    })
  }

  const startsAt = input.startsAt ?? existing.startsAt
  const endsAt = input.endsAt ?? existing.endsAt
  if (endsAt.getTime() <= startsAt.getTime()) {
    throw new HttpError(400, 'Schedule end must be after start')
  }

  const nextRiderId = input.riderId ?? existing.riderId
  if (nextRiderId !== existing.riderId) {
    const rider = await prisma.rider.findFirst({
      where: {
        id: nextRiderId,
        storeId: input.storeId,
        active: true,
        approvalStatus: 'approved',
      },
    })
    if (!rider) throw new HttpError(404, 'Approved rider not found for this pharmacy')
  }

  const overlap = await prisma.riderDutySchedule.findFirst({
    where: {
      riderId: nextRiderId,
      status: 'scheduled',
      id: { not: existing.id },
      startsAt: { lt: endsAt },
      endsAt: { gt: startsAt },
    },
  })
  if (overlap) throw new HttpError(409, 'Rider already has an overlapping scheduled shift')

  return prisma.riderDutySchedule.update({
    where: { id: existing.id },
    data: {
      startsAt,
      endsAt,
      riderId: nextRiderId,
      ...(input.notes != null ? { notes: input.notes.trim() } : {}),
    },
  })
}

async function loadShiftsForHoursWindow(input: {
  riderId: string
  storeId?: string
  fromDate: string
  toDate: string
}) {
  const from = pakistanDayStartUtc(input.fromDate)
  const to = pakistanDayEndUtc(input.toDate)
  return prisma.riderDutyShift.findMany({
    where: {
      riderId: input.riderId,
      ...(input.storeId ? { storeId: input.storeId } : {}),
      startedAt: { lt: to },
      OR: [{ endedAt: null }, { endedAt: { gt: from } }],
    },
    include: { breaks: { orderBy: { startedAt: 'asc' } } },
    orderBy: { startedAt: 'asc' },
  })
}

export async function getRiderDailyHours(input: {
  riderId: string
  storeId?: string
  date?: string
  from?: string
  to?: string
}) {
  const today = pakistanDateKey(new Date())
  const fromDate = input.from || input.date || today
  const toDate = input.to || input.date || today
  if (pakistanDayStartUtc(toDate).getTime() < pakistanDayStartUtc(fromDate).getTime()) {
    throw new HttpError(400, 'to date must be on or after from date')
  }
  // Cap history window to 93 days to keep rollups bounded.
  const spanDays =
    (pakistanDayStartUtc(toDate).getTime() - pakistanDayStartUtc(fromDate).getTime()) /
      86400000 +
    1
  if (spanDays > 93) throw new HttpError(400, 'Date range cannot exceed 93 days')

  const shifts = await loadShiftsForHoursWindow({
    riderId: input.riderId,
    storeId: input.storeId,
    fromDate,
    toDate,
  })
  const inputs = shifts.map(toHoursInput)
  const days = rollupDailyWorkingHours(inputs, { fromDate, toDate })
  const todaySummary = summarizeHoursForDate(inputs, today)
  return {
    timezone: RIDER_HOURS_TIMEZONE,
    from: fromDate,
    to: toDate,
    today: todaySummary,
    days,
    totals: {
      workedMs: days.reduce((sum, d) => sum + d.workedMs, 0),
      breakMs: days.reduce((sum, d) => sum + d.breakMs, 0),
      shiftCount: new Set(days.flatMap((d) => d.shiftIds)).size,
    },
  }
}

