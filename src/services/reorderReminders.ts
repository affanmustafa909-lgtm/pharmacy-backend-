import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { notifyCustomer } from './notifications.js'

export const REORDER_KIND = 'reorder'
const SCHEDULER_TZ = process.env.TZ || 'UTC'

let running = false

export function reminderTimezone() {
  return SCHEDULER_TZ
}

function addDays(date: Date, days: number) {
  const next = new Date(date.getTime())
  next.setUTCDate(next.getUTCDate() + days)
  return next
}

export function parseIntervalDays(frequency: string, fallback = 30) {
  const match = frequency.match(/(\d+)\s*day/i)
  if (match) return Math.max(1, Number(match[1]))
  if (/weekly/i.test(frequency)) return 7
  if (/monthly/i.test(frequency)) return 30
  if (/once/i.test(frequency)) return 0
  return fallback
}

export async function getReorderReminderPreference(customerId: string) {
  const user = await prisma.user.findUnique({
    where: { id: customerId },
    select: { reorderRemindersEnabled: true },
  })
  return { reorderRemindersEnabled: user?.reorderRemindersEnabled ?? true }
}

export async function setReorderReminderPreference(customerId: string, enabled: boolean) {
  const updated = await prisma.user.update({
    where: { id: customerId },
    data: { reorderRemindersEnabled: enabled },
    select: { reorderRemindersEnabled: true },
  })
  return { reorderRemindersEnabled: updated.reorderRemindersEnabled }
}

export async function createReorderReminder(input: {
  customerId: string
  customerName: string
  familyMemberId?: string | null
  medicine: string
  productId?: string | null
  orderNumber?: string | null
  intervalDays: number
  firstDueAt: Date
}) {
  const intervalDays = Math.max(1, Math.min(365, Math.floor(input.intervalDays)))
  const firstDueAt = input.firstDueAt
  if (Number.isNaN(firstDueAt.getTime())) throw new HttpError(400, 'Choose a valid reminder date')
  if (firstDueAt.getTime() < Date.now() - 60_000) {
    throw new HttpError(400, 'Reminder date must be in the future')
  }

  const duplicate = await prisma.reminder.findFirst({
    where: {
      customerId: input.customerId,
      familyMemberId: input.familyMemberId ?? null,
      kind: REORDER_KIND,
      enabled: true,
      productId: input.productId || null,
      orderNumber: input.orderNumber || null,
      medicine: input.medicine,
    },
  })
  if (duplicate) {
    throw new HttpError(409, 'You already have an active reorder reminder for this item', 'REMINDER_EXISTS')
  }

  const frequency = `Every ${intervalDays} days`
  const created = await prisma.reminder.create({
    data: {
      customerId: input.customerId,
      customerName: input.customerName,
      familyMemberId: input.familyMemberId ?? null,
      medicine: input.medicine,
      time: firstDueAt.toISOString(),
      frequency,
      enabled: true,
      productId: input.productId || null,
      orderNumber: input.orderNumber || null,
      kind: REORDER_KIND,
      intervalDays,
      nextFireAt: firstDueAt,
      snoozedUntil: null,
    },
  })
  return created
}

export async function completeReorderReminder(input: { customerId: string; reminderId: string }) {
  const existing = await prisma.reminder.findUnique({ where: { id: input.reminderId } })
  if (!existing || existing.customerId !== input.customerId) {
    throw new HttpError(404, 'Reminder not found')
  }
  return prisma.reminder.update({
    where: { id: existing.id },
    data: { enabled: false, nextFireAt: null, snoozedUntil: null },
  })
}

export async function snoozeReorderReminder(input: {
  customerId: string
  reminderId: string
  hours: number
}) {
  const hours = Math.max(1, Math.min(72, input.hours))
  const existing = await prisma.reminder.findUnique({ where: { id: input.reminderId } })
  if (!existing || existing.customerId !== input.customerId) {
    throw new HttpError(404, 'Reminder not found')
  }
  const snoozedUntil = new Date(Date.now() + hours * 60 * 60 * 1000)
  const nextFireAt =
    existing.kind === REORDER_KIND
      ? snoozedUntil
      : existing.nextFireAt && existing.nextFireAt > snoozedUntil
        ? existing.nextFireAt
        : snoozedUntil
  return prisma.reminder.update({
    where: { id: existing.id },
    data: {
      snoozedUntil,
      nextFireAt: existing.kind === REORDER_KIND ? nextFireAt : existing.nextFireAt,
      enabled: true,
    },
  })
}

/**
 * Process due reorder reminders into CustomerNotification inbox entries.
 * Safe against overlapping runs via in-process lock; skips customers with prefs disabled.
 */
export async function processDueReorderReminders(now = new Date()) {
  if (running) {
    return { skipped: true, processed: 0, notified: 0, timezone: SCHEDULER_TZ }
  }
  running = true
  let processed = 0
  let notified = 0
  try {
    const due = await prisma.reminder.findMany({
      where: {
        kind: REORDER_KIND,
        enabled: true,
        nextFireAt: { lte: now },
        OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }],
      },
      take: 100,
      orderBy: { nextFireAt: 'asc' },
    })

    for (const reminder of due) {
      processed += 1
      if (!reminder.customerId) continue

      const prefs = await getReorderReminderPreference(reminder.customerId)
      if (!prefs.reorderRemindersEnabled) {
        // Still advance schedule so a backlog does not dump when re-enabled.
        const interval = reminder.intervalDays > 0 ? reminder.intervalDays : parseIntervalDays(reminder.frequency)
        const base = reminder.nextFireAt && reminder.nextFireAt > now ? reminder.nextFireAt : now
        await prisma.reminder.update({
          where: { id: reminder.id },
          data: {
            nextFireAt: addDays(base, interval || 30),
            snoozedUntil: null,
            time: addDays(base, interval || 30).toISOString(),
          },
        })
        continue
      }

      // Duplicate guard: same reminder notified in the last 20 hours.
      if (reminder.lastNotifiedAt && now.getTime() - reminder.lastNotifiedAt.getTime() < 20 * 60 * 60 * 1000) {
        const interval = reminder.intervalDays > 0 ? reminder.intervalDays : parseIntervalDays(reminder.frequency)
        const base = reminder.nextFireAt ?? now
        await prisma.reminder.update({
          where: { id: reminder.id },
          data: {
            nextFireAt: addDays(base, interval || 30),
            snoozedUntil: null,
          },
        })
        continue
      }

      const recent = await prisma.customerNotification.findFirst({
        where: {
          customerId: reminder.customerId,
          type: 'reorder',
          createdAt: { gte: new Date(now.getTime() - 20 * 60 * 60 * 1000) },
          data: { path: ['reminderId'], equals: reminder.id },
        },
      })
      if (!recent) {
        await notifyCustomer({
          customerId: reminder.customerId,
          type: 'reorder',
          title: 'Time to reorder',
          body: `Reminder: consider reordering ${reminder.medicine}.`,
          data: {
            reminderId: reminder.id,
            productId: reminder.productId,
            orderNumber: reminder.orderNumber,
            kind: 'reorder',
          },
        })
        notified += 1
      }

      const interval = reminder.intervalDays > 0 ? reminder.intervalDays : parseIntervalDays(reminder.frequency)
      const next = addDays(now, interval || 30)
      await prisma.reminder.update({
        where: { id: reminder.id },
        data: {
          lastNotifiedAt: now,
          nextFireAt: next,
          snoozedUntil: null,
          time: next.toISOString(),
          frequency: `Every ${interval || 30} days`,
        },
      })
    }

    return { skipped: false, processed, notified, timezone: SCHEDULER_TZ }
  } finally {
    running = false
  }
}

export function startReorderReminderScheduler(intervalMs = 60_000) {
  const tick = () => {
    void processDueReorderReminders().catch((error) => {
      console.error('[reorder-reminders]', error instanceof Error ? error.message : error)
    })
  }
  tick()
  return setInterval(tick, intervalMs)
}
