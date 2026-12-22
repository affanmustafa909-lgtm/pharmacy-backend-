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

export const DEFAULT_CUSTOMER_NOTIFICATION_PREFS = {
  orders: true,
  payments: true,
  prescriptions: true,
  cabinet: true,
  reminders: true,
  scannerAssistance: true,
  scannerReports: true,
  scannerReviews: true,
  family: true,
  subscriptions: true,
  store: true,
  account: true,
} as const

export type CustomerNotificationPrefKey = keyof typeof DEFAULT_CUSTOMER_NOTIFICATION_PREFS

type NotificationPrefs = Partial<Record<CustomerNotificationPrefKey, boolean>>

const DEDUPE_WINDOW_MS = 3 * 60 * 1000
const FINGERPRINT_KEYS = [
  'orderNumber',
  'status',
  'kind',
  'subscriptionId',
  'refillId',
  'reminderId',
  'prescriptionNumber',
  'accessId',
  'medicationId',
  'threadId',
  'storeId',
  'productId',
  'pendingMedicineId',
  'reportId',
  'requestId',
  'returnNumber',
  'dedupeKey',
] as const

const PUSH_DATA_ALLOWLIST = new Set([
  'orderNumber',
  'status',
  'kind',
  'subscriptionId',
  'refillId',
  'reminderId',
  'prescriptionNumber',
  'accessId',
  'medicationId',
  'threadId',
  'storeId',
  'productId',
  'familyMemberId',
  'pendingMedicineId',
  'reportId',
  'requestId',
  'returnNumber',
  'type',
])

export function notificationCategory(type: string): CustomerNotificationPrefKey {
  if (type.startsWith('scanner_assistance') || type === 'scanner_assistance_status') {
    return 'scannerAssistance'
  }
  if (type.startsWith('scanner_report') || type === 'scanner_report_status') {
    return 'scannerReports'
  }
  if (
    type.startsWith('scanner_') ||
    type === 'scanner_needs_information' ||
    type === 'scanner_medicine_verified' ||
    type === 'scan_safety'
  ) {
    return 'scannerReviews'
  }
  if (type.startsWith('prescription') || type.includes('rx_') || type === 'pharmacist_message') {
    return 'prescriptions'
  }
  if (type.startsWith('subscription')) return 'subscriptions'
  if (type === 'reorder' || type === 'refill' || type.startsWith('reminder')) return 'reminders'
  if (type === 'cabinet' || type === 'stock' || type === 'low_stock') return 'cabinet'
  if (type.startsWith('family') || type.startsWith('caregiver')) return 'family'
  if (type === 'payment' || type === 'refund') return 'payments'
  if (type === 'store') return 'store'
  if (type === 'account' || type === 'security') return 'account'
  return 'orders'
}

function prefsAllow(type: string, prefs: NotificationPrefs) {
  const key = notificationCategory(type)
  return prefs[key] !== false
}

function fingerprint(type: string, title: string, data: Record<string, unknown>) {
  const parts = [type]
  for (const key of FINGERPRINT_KEYS) {
    const value = data[key]
    if (typeof value === 'string' && value.trim()) parts.push(`${key}:${value.trim()}`)
  }
  if (parts.length === 1) parts.push(`title:${title}`)
  return parts.join('|')
}

function sanitizePushData(type: string, data: Record<string, unknown>) {
  const out: Record<string, unknown> = { type }
  for (const [key, value] of Object.entries(data)) {
    if (!PUSH_DATA_ALLOWLIST.has(key)) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value
    }
  }
  return out
}

/** Lock-screen copy stays generic. Inbox rows keep the authenticated detail. */
export function lockScreenPushCopy(type: string) {
  const category = notificationCategory(type)
  if (type === 'delivery_otp') {
    return {
      title: 'Hera Pharmacy',
      body: 'Delivery verification is ready in the Hera app.',
    }
  }
  const bodies: Record<CustomerNotificationPrefKey, string> = {
    orders: 'Open Hera to see your order update.',
    payments: 'Open Hera to see a payment update.',
    prescriptions: 'Open Hera to see a prescription or pharmacist update.',
    cabinet: 'Open Hera to see a medicine cabinet update.',
    reminders: 'Open Hera for a medicine reminder.',
    scannerAssistance: 'Open Hera to see a pharmacist assistance update.',
    scannerReports: 'Open Hera to see a scan report update.',
    scannerReviews: 'Open Hera to see a medicine scan update.',
    family: 'Open Hera to see a family access update.',
    subscriptions: 'Open Hera to see a refill update.',
    store: 'Open Hera to see a pharmacy update.',
    account: 'Open Hera to see an account security update.',
  }
  return { title: 'Hera Pharmacy', body: bodies[category] }
}

async function findRecentDuplicate(
  customerId: string,
  type: string,
  title: string,
  data: Record<string, unknown>,
) {
  const since = new Date(Date.now() - DEDUPE_WINDOW_MS)
  const recent = await prisma.customerNotification.findMany({
    where: { customerId, type, createdAt: { gte: since } },
    orderBy: { createdAt: 'desc' },
    take: 20,
  })
  const key = fingerprint(type, title, data)
  return recent.find((row) => fingerprint(row.type, row.title, asDataRecord(row.data)) === key) ?? null
}

/**
 * Customer inbox + optional FCM (same Firebase Admin creds as rider).
 * Never put medical detail into push/lock-screen text.
 * Failures are swallowed so order, payment, and care actions still complete.
 */
export async function notifyCustomer(input: {
  customerId: string
  type: string
  title: string
  body: string
  data?: Prisma.InputJsonValue
}) {
  try {
    const user = await prisma.user.findUnique({
      where: { id: input.customerId },
      select: { notificationPrefs: true, role: true },
    })
    if (!user || user.role !== 'CUSTOMER') return null
    const prefs = {
      ...DEFAULT_CUSTOMER_NOTIFICATION_PREFS,
      ...(asDataRecord(user.notificationPrefs) as NotificationPrefs),
    }
    if (!prefsAllow(input.type, prefs)) {
      return null
    }

    const dataObject = asDataRecord(input.data)
    const duplicate = await findRecentDuplicate(
      input.customerId,
      input.type,
      input.title,
      dataObject,
    )
    if (duplicate) return duplicate

    const row = await prisma.customerNotification.create({
      data: {
        customerId: input.customerId,
        type: input.type,
        title: input.title,
        body: input.body,
        data: input.data ?? {},
      },
    })

    const pushCopy = lockScreenPushCopy(input.type)
    // Best-effort remote push — never fail the primary inbox write.
    void sendCustomerPush({
      customerId: input.customerId,
      notificationId: row.id,
      title: pushCopy.title,
      body: pushCopy.body,
      data: sanitizePushData(input.type, dataObject),
    }).catch(() => undefined)

    return row
  } catch (error) {
    console.error(
      '[notifications]',
      error instanceof Error ? error.message : 'Could not write customer notification',
    )
    return null
  }
}

export async function notifyCustomersWithOpenOrders(input: {
  storeId: string
  type: string
  title: string
  body: string
  data?: Prisma.InputJsonValue
}) {
  const orders = await prisma.order.findMany({
    where: {
      storeId: input.storeId,
      status: { notIn: ['delivered', 'cancelled', 'collected'] },
    },
    select: { customerId: true },
    distinct: ['customerId'],
    take: 200,
  })
  for (const order of orders) {
    await notifyCustomer({
      customerId: order.customerId,
      type: input.type,
      title: input.title,
      body: input.body,
      data: { ...asDataRecord(input.data), storeId: input.storeId },
    })
  }
  return { notified: orders.length }
}

export async function notifyScanSafetyAlert(input: {
  customerId?: string
  safety?: unknown
  scanKey?: string
}) {
  if (!input.customerId || !input.safety || typeof input.safety !== 'object') return null
  const safety = input.safety as {
    allergy?: { status?: string }
    interactions?: { status?: string }
  }
  const allergyHit =
    safety.allergy?.status === 'known_match' || safety.allergy?.status === 'possible_match'
  const interactionHit = safety.interactions?.status === 'found'
  if (!allergyHit && !interactionHit) return null
  return notifyCustomer({
    customerId: input.customerId,
    type: 'scan_safety',
    title: 'Scan safety warning',
    body: 'A recent medicine scan found a possible safety warning. Open Medicine Safety to review it with care.',
    data: {
      kind: 'scan_safety',
      dedupeKey: input.scanKey || 'scan_safety',
    },
  })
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
