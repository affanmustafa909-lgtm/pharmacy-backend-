import type { RiderDutyShift, RiderDutySchedule } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'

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
  const upcoming = await prisma.riderDutySchedule.findMany({
    where: {
      riderId,
      status: 'scheduled',
      endsAt: { gte: new Date() },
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

  const created = await prisma.$transaction(async (tx) => {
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
