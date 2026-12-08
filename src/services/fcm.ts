import { prisma } from '../lib/prisma.js'

type PushPayload = {
  riderId: string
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

/**
 * Sends FCM to all registered rider device tokens.
 * No-ops when Firebase Admin credentials are not configured.
 * Stale tokens are removed automatically.
 */
export async function sendRiderPush(input: PushPayload) {
  const msg = await getMessaging()
  if (!msg) return { sent: 0, skipped: true as const, reason: disabledReason }

  const tokens = await prisma.riderDeviceToken.findMany({
    where: { riderId: input.riderId },
    select: { token: true },
  })
  if (!tokens.length) return { sent: 0, skipped: false as const }

  const data = {
    ...stringifyData(input.data),
    notificationId: input.notificationId,
    type: String(input.data?.type ?? 'order'),
  }

  const response = await msg.sendEachForMulticast({
    tokens: tokens.map((row) => row.token),
    notification: {
      title: input.title,
      body: input.body,
    },
    data,
    android: {
      priority: 'high',
      notification: {
        // Must match Rider App Notifee channel (`hera_rider_orders_v3`).
        // Custom sound: android/app/src/main/res/raw/rider_notify.wav
        channelId: 'hera_rider_orders_v3',
        sound: 'rider_notify',
        defaultSound: false,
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
      stale.push(tokens[index]!.token)
    }
  })
  if (stale.length) {
    await prisma.riderDeviceToken.deleteMany({ where: { token: { in: stale } } })
  }

  return {
    sent: response.successCount,
    failed: response.failureCount,
    skipped: false as const,
  }
}
