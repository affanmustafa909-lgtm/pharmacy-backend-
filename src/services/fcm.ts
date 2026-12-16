import { prisma } from '../lib/prisma.js'

type RiderPushPayload = {
  riderId: string
  notificationId: string
  title: string
  body: string
  data?: Record<string, unknown>
}

type CustomerPushPayload = {
  customerId: string
  notificationId: string
  title: string
  body: string
  data?: Record<string, unknown>
}

type Messaging = {
  sendEachForMulticast: (message: {
    tokens: string[]
    notification: { title: string; body: string }
    data: Record<string, string>
    android: {
      priority: 'high'
      notification: {
        channelId: string
        sound: string
        defaultSound: boolean
        notificationCount: number
      }
    }
  }) => Promise<{
    successCount: number
    failureCount: number
    responses: Array<{ success: boolean; error?: { code?: string } }>
  }>
}

let initAttempted = false
let messaging: Messaging | null = null
let disabledReason: string | null = null

async function getMessaging(): Promise<Messaging | null> {
  if (initAttempted) return messaging
  initAttempted = true

  const inline = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim()
  const credPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim()
  if (!inline && !credPath) {
    disabledReason =
      'FCM disabled: set FIREBASE_SERVICE_ACCOUNT_JSON or GOOGLE_APPLICATION_CREDENTIALS'
    messaging = null
    return null
  }

  try {
    const admin = await import('firebase-admin')
    if (!admin.apps.length) {
      if (inline) {
        const parsed = JSON.parse(inline) as Record<string, string>
        admin.initializeApp({
          credential: admin.credential.cert(parsed as Parameters<typeof admin.credential.cert>[0]),
        })
      } else {
        admin.initializeApp({
          credential: admin.credential.applicationDefault(),
        })
      }
    }
    messaging = admin.messaging() as unknown as Messaging
    disabledReason = null
    return messaging
  } catch (error) {
    messaging = null
    disabledReason =
      error instanceof Error ? `FCM init failed: ${error.message}` : 'FCM init failed'
    return null
  }
}

export function getFcmStatus() {
  return {
    configured: Boolean(
      process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim() ||
        process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim(),
    ),
    ready: Boolean(messaging),
    disabledReason,
  }
}

function stringifyData(data?: Record<string, unknown>) {
  const out: Record<string, string> = {}
  if (!data) return out
  for (const [key, value] of Object.entries(data)) {
    if (value == null) continue
    out[key] = typeof value === 'string' ? value : JSON.stringify(value)
  }
  return out
}

async function sendMulticast(input: {
  tokens: string[]
  title: string
  body: string
  data: Record<string, string>
  channelId: string
  sound?: string
}) {
  const msg = await getMessaging()
  if (!msg) return { sent: 0, skipped: true as const, reason: disabledReason, stale: [] as string[] }
  if (!input.tokens.length) return { sent: 0, skipped: false as const, stale: [] as string[] }

  const response = await msg.sendEachForMulticast({
    tokens: input.tokens,
    notification: {
      title: input.title,
      body: input.body,
    },
    data: input.data,
    android: {
      priority: 'high',
      notification: {
        channelId: input.channelId,
        sound: input.sound || 'default',
        defaultSound: !input.sound || input.sound === 'default',
        notificationCount: 1,
      },
    },
  })

  const stale: string[] = []
  response.responses.forEach((result, index) => {
    if (result.success) return
    const code = result.error?.code || ''
    if (
      code.includes('registration-token-not-registered') ||
      code.includes('invalid-registration-token') ||
      code.includes('invalid-argument')
    ) {
      stale.push(input.tokens[index]!)
    }
  })

  return {
    sent: response.successCount,
    failed: response.failureCount,
    skipped: false as const,
    stale,
  }
}

/**
 * Sends FCM to all registered rider device tokens.
 * No-ops when Firebase Admin credentials are not configured.
 * Stale tokens are removed automatically.
 */
export async function sendRiderPush(input: RiderPushPayload) {
  const tokens = await prisma.riderDeviceToken.findMany({
    where: { riderId: input.riderId },
    select: { token: true },
  })
  const data = {
    ...stringifyData(input.data),
    notificationId: input.notificationId,
    type: String(input.data?.type ?? 'order'),
  }
  const result = await sendMulticast({
    tokens: tokens.map((row) => row.token),
    title: input.title,
    body: input.body,
    data,
    // Must match Rider App Notifee channel (`hera_rider_orders_v3`).
    channelId: 'hera_rider_orders_v3',
    sound: 'rider_notify',
  })
  if (result.stale.length) {
    await prisma.riderDeviceToken.deleteMany({ where: { token: { in: result.stale } } })
  }
  return {
    sent: result.sent,
    failed: result.failed,
    skipped: result.skipped,
    reason: result.reason,
  }
}

/**
 * Sends FCM to registered customer device tokens.
 * Reuses the same Firebase Admin credentials as rider push — no second system.
 */
export async function sendCustomerPush(input: CustomerPushPayload) {
  const tokens = await prisma.customerDeviceToken.findMany({
    where: { customerId: input.customerId },
    select: { token: true },
  })
  const data = {
    ...stringifyData(input.data),
    notificationId: input.notificationId,
    type: String(input.data?.type ?? 'order'),
  }
  const result = await sendMulticast({
    tokens: tokens.map((row) => row.token),
    title: input.title,
    body: input.body,
    data,
    channelId: 'hera_customer_orders_v1',
    sound: 'default',
  })
  if (result.stale.length) {
    await prisma.customerDeviceToken.deleteMany({ where: { token: { in: result.stale } } })
  }
  return {
    sent: result.sent,
    failed: result.failed,
    skipped: result.skipped,
    reason: result.reason,
  }
}
