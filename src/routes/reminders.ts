import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../lib/prisma.js'
import { HttpError } from '../lib/http.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { notifyCustomer } from '../services/notifications.js'
import { resolveFamilyAccess } from '../services/familyAccess.js'
import {
  REORDER_KIND,
  completeReorderReminder,
  createReorderReminder,
  getReorderReminderPreference,
  setReorderReminderPreference,
  snoozeReorderReminder,
} from '../services/reorderReminders.js'

function mapReminder(item: {
  id: string
  familyMemberId: string | null
  medicine: string
  time: string
  frequency: string
  enabled: boolean
  adherence: number
  productId: string | null
  orderNumber: string | null
  snoozedUntil: Date | null
  kind?: string
  intervalDays?: number
  nextFireAt?: Date | null
  lastNotifiedAt?: Date | null
}) {
  return {
    id: item.id,
    familyMemberId: item.familyMemberId,
    medicine: item.medicine,
    time: item.time,
    frequency: item.frequency,
    enabled: item.enabled,
    adherence: item.adherence,
    productId: item.productId,
    orderNumber: item.orderNumber,
    snoozedUntil: item.snoozedUntil?.toISOString() ?? null,
    kind: item.kind ?? 'dose',
    intervalDays: item.intervalDays ?? 0,
    nextFireAt: item.nextFireAt?.toISOString() ?? null,
    lastNotifiedAt: item.lastNotifiedAt?.toISOString() ?? null,
  }
}


async function resolveReminderAccess(
  actorId: string,
  reminder: { customerId: string | null; familyMemberId: string | null },
) {
  const access = await resolveFamilyAccess({
    actorId,
    familyMemberId: reminder.familyMemberId,
    permission: 'manageReminders',
  })

  if (
    reminder.customerId !== access.ownerId ||
    reminder.familyMemberId !== access.familyMemberId
  ) {
    throw new HttpError(404, 'Reminder not found')
  }

  return access
}
export const reminderRouter = Router()
reminderRouter.use(requireAuth, requireRole('CUSTOMER'))

reminderRouter.get('/preferences', async (req, res, next) => {
  try {
    const prefs = await getReorderReminderPreference(req.user!.id)
    res.json(prefs)
  } catch (error) {
    next(error)
  }
})

reminderRouter.patch('/preferences', async (req, res, next) => {
  try {
    const body = z.object({ reorderRemindersEnabled: z.boolean() }).parse(req.body)
    const prefs = await setReorderReminderPreference(req.user!.id, body.reorderRemindersEnabled)
    res.json(prefs)
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Check the preference') : error)
  }
})

reminderRouter.get('/mine', async (req, res, next) => {
  try {
    const requestedMemberId =
      typeof req.query.familyMemberId === 'string' ? req.query.familyMemberId : undefined

    const access = await resolveFamilyAccess({
      actorId: req.user!.id,
      familyMemberId: requestedMemberId,
      permission: 'manageReminders',
    })

    const reminders = await prisma.reminder.findMany({
      where: {
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
      },
      orderBy: [{ kind: 'asc' }, { medicine: 'asc' }],
    })

    res.json({ reminders: reminders.map(mapReminder) })
  } catch (error) {
    next(error)
  }
})
reminderRouter.post('/reorder', async (req, res, next) => {
  try {
    const body = z.object({
      medicine: z.string().trim().min(1).max(120),
      productId: z.string().optional(),
      orderNumber: z.string().optional(),
      familyMemberId: z.string().trim().min(1).max(100).optional(),
      intervalDays: z.number().int().min(1).max(365).default(30),
      dueAt: z.string().datetime({ offset: true }).or(z.string().datetime()),
    }).parse(req.body)

    const access = await resolveFamilyAccess({
      actorId: req.user!.id,
      familyMemberId: body.familyMemberId,
      permission: 'manageReminders',
    })

    const created = await createReorderReminder({
      customerId: access.ownerId,
      customerName: access.member.displayName,
      familyMemberId: access.familyMemberId,
      medicine: body.medicine,
      productId: body.productId,
      orderNumber: body.orderNumber,
      intervalDays: body.intervalDays,
      firstDueAt: new Date(body.dueAt),
    })
    res.status(201).json({ reminder: mapReminder(created) })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Check the reorder reminder details') : error)
  }
})
reminderRouter.post('/', async (req, res, next) => {
  try {
    const body = z.object({
      medicine: z.string().trim().min(1).max(120),
      time: z.string().trim().min(1).max(40),
      frequency: z.string().trim().min(1).max(80),
      productId: z.string().optional(),
      orderNumber: z.string().optional(),
      familyMemberId: z.string().trim().min(1).max(100).optional(),
    }).parse(req.body)

    const access = await resolveFamilyAccess({
      actorId: req.user!.id,
      familyMemberId: body.familyMemberId,
      permission: 'manageReminders',
    })

    const created = await prisma.reminder.create({
      data: {
        customerId: access.ownerId,
        customerName: access.member.displayName,
        familyMemberId: access.familyMemberId,
        medicine: body.medicine,
        time: body.time,
        frequency: body.frequency,
        productId: body.productId || null,
        orderNumber: body.orderNumber || null,
        enabled: true,
        kind: 'dose',
      },
    })
    res.status(201).json({ reminder: mapReminder(created) })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Check the reminder details') : error)
  }
})
reminderRouter.patch('/:id', async (req, res, next) => {
  try {
    const existing = await prisma.reminder.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Reminder not found')
    const access = await resolveReminderAccess(req.user!.id, existing)

    const body = z.object({
      medicine: z.string().trim().min(1).max(120).optional(),
      time: z.string().trim().min(1).max(80).optional(),
      frequency: z.string().trim().min(1).max(80).optional(),
      enabled: z.boolean().optional(),
      productId: z.string().nullable().optional(),
      orderNumber: z.string().nullable().optional(),
      intervalDays: z.number().int().min(1).max(365).optional(),
      nextFireAt: z.string().datetime({ offset: true }).or(z.string().datetime()).nullable().optional(),
    }).parse(req.body)

    const updated = await prisma.reminder.update({
      where: { id: existing.id },
      data: {
        customerId: access.ownerId,
        customerName: access.member.displayName,
        familyMemberId: access.familyMemberId,
        ...(body.medicine != null ? { medicine: body.medicine } : {}),
        ...(body.time != null ? { time: body.time } : {}),
        ...(body.frequency != null ? { frequency: body.frequency } : {}),
        ...(body.enabled != null ? { enabled: body.enabled } : {}),
        ...(body.productId !== undefined ? { productId: body.productId } : {}),
        ...(body.orderNumber !== undefined ? { orderNumber: body.orderNumber } : {}),
        ...(body.intervalDays != null ? { intervalDays: body.intervalDays } : {}),
        ...(body.nextFireAt !== undefined
          ? { nextFireAt: body.nextFireAt ? new Date(body.nextFireAt) : null }
          : {}),
      },
    })
    res.json({ reminder: mapReminder(updated) })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Check the reminder details') : error)
  }
})
reminderRouter.post('/:id/toggle', async (req, res, next) => {
  try {
    const existing = await prisma.reminder.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Reminder not found')
    const access = await resolveReminderAccess(req.user!.id, existing)

    const updated = await prisma.reminder.update({
      where: { id: existing.id },
      data: {
        enabled: !existing.enabled,
        customerId: access.ownerId,
        customerName: access.member.displayName,
        familyMemberId: access.familyMemberId,
        snoozedUntil: null,
      },
    })
    res.json({ id: updated.id, enabled: updated.enabled })
  } catch (error) {
    next(error)
  }
})
reminderRouter.post('/:id/snooze', async (req, res, next) => {
  try {
    const hours = z.object({ hours: z.number().int().min(1).max(72).default(4) }).parse(req.body).hours
    const existing = await prisma.reminder.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Reminder not found')
    const access = await resolveReminderAccess(req.user!.id, existing)

    if (existing.kind === REORDER_KIND) {
      const updated = await snoozeReorderReminder({
        customerId: access.ownerId,
        reminderId: existing.id,
        hours,
      })
      await notifyCustomer({
        customerId: access.ownerId,
        type: 'reorder',
        title: 'Reorder reminder snoozed',
        body: `${updated.medicine} snoozed for ${hours} hours.`,
        data: { reminderId: updated.id, productId: updated.productId, orderNumber: updated.orderNumber },
      })
      res.json({ reminder: mapReminder(updated) })
      return
    }

    const snoozedUntil = new Date(Date.now() + hours * 60 * 60 * 1000)
    const updated = await prisma.reminder.update({
      where: { id: existing.id },
      data: {
        enabled: false,
        snoozedUntil,
        customerId: access.ownerId,
        customerName: access.member.displayName,
        familyMemberId: access.familyMemberId,
      },
    })
    await notifyCustomer({
      customerId: access.ownerId,
      type: 'refill',
      title: 'Reminder snoozed',
      body: `${updated.medicine} is snoozed for ${hours} hours.`,
      data: { reminderId: updated.id, productId: updated.productId, orderNumber: updated.orderNumber },
    })
    res.json({ reminder: mapReminder(updated) })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Check the snooze details') : error)
  }
})
reminderRouter.post('/:id/complete', async (req, res, next) => {
  try {
    const existing = await prisma.reminder.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Reminder not found')

    const access = await resolveReminderAccess(req.user!.id, existing)

    const updated = await completeReorderReminder({
      customerId: access.ownerId,
      reminderId: existing.id,
    })
    res.json({ reminder: mapReminder(updated) })
  } catch (error) {
    next(error)
  }
})

reminderRouter.delete('/:id', async (req, res, next) => {
  try {
    const existing = await prisma.reminder.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Reminder not found')

    await resolveReminderAccess(req.user!.id, existing)

    await prisma.reminder.delete({ where: { id: existing.id } })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})
