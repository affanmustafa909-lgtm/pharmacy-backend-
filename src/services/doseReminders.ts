import { prisma } from '../lib/prisma.js'
import { notifyCustomer } from './notifications.js'

const TZ = 'Asia/Karachi'
const FIRE_WINDOW_MINUTES = 30

let running = false

function karachiParts(date: Date) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date)
  const read = (type: string) => parts.find((part) => part.type === type)?.value || ''
  return {
    dateKey: `${read('year')}-${read('month')}-${read('day')}`,
    weekday: read('weekday'),
    minutes: Number(read('hour')) * 60 + Number(read('minute')),
  }
}

export function parseReminderClock(value: string): number | null {
  const text = value.trim()
  const ampm = text.match(/^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)$/i)
  if (ampm) {
    let hour = Number(ampm[1])
    const minute = Number(ampm[2] || '0')
    const suffix = ampm[3]!.toUpperCase()
    if (hour < 1 || hour > 12 || minute > 59) return null
    if (suffix === 'AM') hour = hour === 12 ? 0 : hour
    else hour = hour === 12 ? 12 : hour + 12
    return hour * 60 + minute
  }
  const h24 = text.match(/^(\d{1,2}):(\d{2})$/)
  if (!h24) return null
  const hour = Number(h24[1])
  const minute = Number(h24[2])
  if (hour > 23 || minute > 59) return null
  return hour * 60 + minute
}

function scheduledMinutes(reminder: { time: string; frequency: string }) {
  const first = parseReminderClock(reminder.time)
  if (first == null) return [] as number[]
  if (/twice/i.test(reminder.frequency)) {
    return [first, (first + 12 * 60) % (24 * 60)]
  }
  return [first]
}

function isDueNow(
  reminder: {
    time: string
    frequency: string
    createdAt: Date
    lastNotifiedAt: Date | null
    snoozedUntil: Date | null
  },
  now: Date,
) {
  if (reminder.snoozedUntil && reminder.snoozedUntil > now) return false
  const current = karachiParts(now)
  if (/weekly/i.test(reminder.frequency)) {
    const created = karachiParts(reminder.createdAt)
    if (created.weekday !== current.weekday) return false
  }
  const slots = scheduledMinutes(reminder)
  if (!slots.length) return false
  const dueSlot = slots.find(
    (slot) => current.minutes >= slot && current.minutes < slot + FIRE_WINDOW_MINUTES,
  )
  if (dueSlot == null) return false
  if (reminder.lastNotifiedAt) {
    const last = karachiParts(reminder.lastNotifiedAt)
    if (last.dateKey === current.dateKey) {
      const lastSlot = slots.find(
        (slot) => last.minutes >= slot && last.minutes < slot + FIRE_WINDOW_MINUTES,
      )
      if (lastSlot === dueSlot) return false
    }
  }
  const created = karachiParts(reminder.createdAt)
  if (created.dateKey === current.dateKey && created.minutes > dueSlot) return false
  return true
}

export async function processDueDoseReminders(now = new Date()) {
  if (running) return { skipped: true, processed: 0, notified: 0 }
  running = true
  let processed = 0
  let notified = 0
  try {
    const reminders = await prisma.reminder.findMany({
      where: {
        kind: 'dose',
        enabled: true,
        customerId: { not: null },
      },
      take: 200,
      orderBy: { updatedAt: 'asc' },
    })

    for (const reminder of reminders) {
      processed += 1
      if (!reminder.customerId || !isDueNow(reminder, now)) continue

      const recent = await prisma.customerNotification.findFirst({
        where: {
          customerId: reminder.customerId,
          type: 'reminder',
          createdAt: { gte: new Date(now.getTime() - 20 * 60 * 1000) },
          data: { path: ['reminderId'], equals: reminder.id },
        },
      })
      if (!recent) {
        await notifyCustomer({
          customerId: reminder.customerId,
          type: 'reminder',
          title: 'Medicine reminder',
          body: 'It is time for a scheduled medicine reminder. Open Reminders to mark it taken or snooze it.',
          data: {
            kind: 'dose_reminder',
            reminderId: reminder.id,
            familyMemberId: reminder.familyMemberId,
            productId: reminder.productId,
            orderNumber: reminder.orderNumber,
          },
        })
        notified += 1
      }

      await prisma.reminder.update({
        where: { id: reminder.id },
        data: { lastNotifiedAt: now, snoozedUntil: null },
      })
    }

    return { skipped: false, processed, notified }
  } finally {
    running = false
  }
}

export function startDoseReminderScheduler(intervalMs = 60_000) {
  const tick = () => {
    void processDueDoseReminders().catch((error) => {
      console.error('[dose-reminders]', error instanceof Error ? error.message : error)
    })
  }
  tick()
  return setInterval(tick, intervalMs)
}
