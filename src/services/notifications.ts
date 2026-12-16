import type { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { getFcmStatus, sendCustomerPush, sendRiderPush } from './fcm.js'

/** Informational only — order is no longer assigned to this rider. */
const INFORMATIONAL_ORDER_ACTIONS = new Set(['reassigned_away'])

function asDataRecord(data: unknown): Record<string, unknown> {
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return data as Record<string, unknown>
  }
  return {}
}

function orderNumberFromData(data: unknown): string | null {
  const record = asDataRecord(data)
  const value = record.orderNumber ?? record.number
  if (typeof value === 'string' && value.trim()) return value.trim()
  return null
}

type NotificationPrefs = {
  scannerAssistance?: boolean
  scannerReports?: boolean
  scannerReviews?: boolean
  prescriptions?: boolean
}

function prefsAllow(type: string, prefs: NotificationPrefs) {
  if (type.startsWith('scanner_assistance') || type === 'scanner_assistance_status') {
    return prefs.scannerAssistance !== false
  }
  if (type.startsWith('scanner_report') || type === 'scanner_report_status') {
    return prefs.scannerReports !== false
  }
  if (
    type.startsWith('scanner_medicine') ||
    type === 'scanner_needs_information' ||
    type === 'scanner_medicine_verified'
  ) {
    return prefs.scannerReviews !== false
  }
  if (type.startsWith('prescription') || type.includes('rx_')) {
    return prefs.prescriptions !== false
  }
  return true
}

/**
 * Customer inbox + optional FCM (same Firebase Admin creds as rider).
 * Never put medical detail into push/lock-screen text.
 */
export async function notifyCustomer(input: {
  customerId: string
  type: string
  title: string
  body: string
  data?: Prisma.InputJsonValue
}) {
  const user = await prisma.user.findUnique({
    where: { id: input.customerId },
    select: { notificationPrefs: true },
  })
  const prefs = asDataRecord(user?.notificationPrefs) as NotificationPrefs
  if (!prefsAllow(input.type, prefs)) {
    return null
  }
  const row = await prisma.customerNotification.create({
    data: {
      customerId: input.customerId,
      type: input.type,
      title: input.title,
      body: input.body,
      data: input.data ?? {},
    },
  })

  const dataObject = asDataRecord(input.data)
  // Best-effort remote push — never fail the primary inbox write.
  void sendCustomerPush({
    customerId: input.customerId,
    notificationId: row.id,
    title: input.title,
    body: input.body,
    data: { ...dataObject, type: input.type },
  }).catch(() => undefined)

  return row
}

export function customerPushStatusNote() {
  const status = getFcmStatus()
  if (!status.configured) {
    return 'Customer push uses the same Firebase Admin credentials as Rider. Configure FIREBASE_SERVICE_ACCOUNT_JSON or GOOGLE_APPLICATION_CREDENTIALS, then register a device token from the Customer app.'
  }
  return 'Customer FCM token registration is available. Inbox writes still remain the source of truth.'
}

export async function notifyRiderInbox(input: {
  riderId: string
  userId?: string | null
  type: string
  title: string
  body: string
  data?: Prisma.InputJsonValue
}) {
  const row = await prisma.riderNotification.create({
    data: {
      riderId: input.riderId,
      userId: input.userId ?? null,
      type: input.type,
      title: input.title,
      body: input.body,
      data: input.data ?? {},
    },
  })

  const dataObject = asDataRecord(input.data)

  // Best-effort remote push — never fail the primary inbox write.
  void sendRiderPush({
    riderId: input.riderId,
    notificationId: row.id,
    title: input.title,
    body: input.body,
    data: { ...dataObject, type: input.type },
  }).catch(() => undefined)

  return row
}

/**
 * Remove actionable inbox rows for an order from a rider who no longer owns it.
 * Keeps informational rows such as `reassigned_away`.
 */
export async function revokeActionableRiderOrderNotifications(
  riderId: string,
  orderNumber: string,
) {
  const rows = await prisma.riderNotification.findMany({
    where: {
      riderId,
      type: { in: ['order', 'message'] },
    },
    select: { id: true, data: true },
    take: 200,
  })
  const ids = rows
    .filter((row) => {
      const data = asDataRecord(row.data)
      const number = orderNumberFromData(data)
      if (number !== orderNumber) return false
      const action = typeof data.action === 'string' ? data.action : ''
      return !INFORMATIONAL_ORDER_ACTIONS.has(action)
    })
    .map((row) => row.id)
  if (!ids.length) return { deleted: 0 }
  const result = await prisma.riderNotification.deleteMany({ where: { id: { in: ids } } })
  return { deleted: result.count }
}

export type ScopedRiderNotification = {
  id: string
  type: string
  title: string
  body: string
  data: Record<string, unknown>
  read: boolean
  createdAt: string
  /** True only when the linked order is currently assigned to this rider. */
  orderAccessible: boolean
}

/**
 * Inbox for one authenticated rider.
 * Hides actionable notifications that reference orders no longer owned by the rider,
 * missing orders, or order-number collisions (storeId mismatch after number reuse).
 */
export async function listScopedRiderNotifications(
  riderId: string,
  take = 50,
): Promise<{ notifications: ScopedRiderNotification[]; unreadCount: number }> {
  const rows = await prisma.riderNotification.findMany({
    where: { riderId },
    orderBy: { createdAt: 'desc' },
    take: Math.min(Math.max(take * 4, take), 200),
  })

  const orderNumbers = [
    ...new Set(
      rows
        .map((row) => orderNumberFromData(row.data))
        .filter((value): value is string => Boolean(value)),
    ),
  ]

  const orders = orderNumbers.length
    ? await prisma.order.findMany({
        where: { number: { in: orderNumbers } },
        select: { number: true, riderId: true, storeId: true, status: true },
      })
    : []
  const byNumber = new Map(orders.map((order) => [order.number, order]))

  const notifications: ScopedRiderNotification[] = []
  for (const row of rows) {
    if (notifications.length >= take) break
    const data = asDataRecord(row.data)
    const orderNumber = orderNumberFromData(data)
    const action = typeof data.action === 'string' ? data.action : ''

    if (!orderNumber) {
      notifications.push({
        id: row.id,
        type: row.type,
        title: row.title,
        body: row.body,
        data,
        read: row.read,
        createdAt: row.createdAt.toISOString(),
        orderAccessible: false,
      })
      continue
    }

    const order = byNumber.get(orderNumber)
    if (!order) {
      // Deleted order or recycled number with no current row — never surface as openable.
      continue
    }

    const noteStoreId = typeof data.storeId === 'string' ? data.storeId : null
    if (noteStoreId && noteStoreId !== order.storeId) {
      // Order number collision across stores after deletes/reissues.
      continue
    }

    if (order.riderId === riderId) {
      notifications.push({
        id: row.id,
        type: row.type,
        title: row.title,
        body: row.body,
        data,
        read: row.read,
        createdAt: row.createdAt.toISOString(),
        orderAccessible: true,
      })
      continue
    }

    if (INFORMATIONAL_ORDER_ACTIONS.has(action)) {
      notifications.push({
        id: row.id,
        type: row.type,
        title: row.title,
        body: row.body,
        data,
        read: row.read,
        createdAt: row.createdAt.toISOString(),
        orderAccessible: false,
      })
    }
    // Else: stale assignment / other rider ownership — omit from this rider's inbox.
  }

  const unreadCount = notifications.filter((item) => !item.read).length
  return { notifications, unreadCount }
}
