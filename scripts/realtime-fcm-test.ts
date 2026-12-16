/**
 * Live realtime smoke for rider FCM module against running API on :4000.
 * Walks the same path production uses: login → token → inbox notify → FCM send.
 */
import 'dotenv/config'
import { PrismaClient } from '@prisma/client'
import { notifyRiderInbox } from '../src/services/notifications.js'
import { ensureFcmReady, getFcmStatus, sendRiderPush } from '../src/services/fcm.js'

const API = process.env.API_BASE || 'http://127.0.0.1:4000'
const prisma = new PrismaClient()

type Json = Record<string, any>

async function api(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body == null ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let data: Json = {}
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { raw: text }
  }
  return { ok: res.ok, status: res.status, data }
}

function line(label: string, value: unknown) {
  console.log(`✔ ${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
}

function fail(label: string, detail: unknown): never {
  console.error(`✖ ${label}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  throw new Error(label)
}

async function main() {
  console.log('\n=== Rider FCM realtime test ===\n')

  // 1) Live health
  const health = await api('GET', '/health')
  if (!health.ok || !health.data.fcm?.ready) fail('health/fcm', health.data)
  line('API health', health.data.fcm)

  const pushStatus = await api('GET', '/system/push-status')
  if (!pushStatus.ok || !pushStatus.data.riderFcm?.ready) fail('push-status', pushStatus.data)
  line('push-status', pushStatus.data.riderFcm)

  // 2) Warm FCM in this process too (for direct sendRiderPush)
  await ensureFcmReady()
  const local = getFcmStatus()
  if (!local.ready) fail('local FCM init', local)
  line('local FCM', { ready: local.ready, projectId: local.projectId })

  // 3) Rider login
  const email = 'alex.rider@hera.care'
  const password = process.env.SEED_RIDER_PASSWORD || 'Rider!234'
  const login = await api('POST', '/auth/login', { body: { email, password } })
  if (!login.ok || !login.data.token) fail('rider login', login.data)
  const auth = login.data.token as string
  line('rider login', email)

  const rider = await prisma.rider.findFirst({
    where: { user: { email } },
    select: { id: true, userId: true, name: true, approvalStatus: true, active: true },
  })
  if (!rider?.id) fail('rider profile', 'missing')
  line('rider profile', { id: rider.id, active: rider.active, approval: rider.approvalStatus })

  // 4) Register device token via live API
  const deviceToken = `realtime-fcm-${Date.now()}-${'a'.repeat(48)}`
  const reg = await api('POST', '/rider/push-token', {
    token: auth,
    body: { token: deviceToken, platform: 'android' },
  })
  if (!reg.ok) fail('POST /rider/push-token', reg.data)
  line('token registered', { id: reg.data.id, platform: reg.data.platform })

  const tokenRows = await prisma.riderDeviceToken.count({
    where: { riderId: rider.id, token: deviceToken },
  })
  if (tokenRows !== 1) fail('token persisted', tokenRows)

  // Prefer a real assigned order so scoped inbox surfaces the row; else system-style (no orderNumber).
  const assigned = await prisma.order.findFirst({
    where: { riderId: rider.id },
    orderBy: { createdAt: 'desc' },
    select: { number: true, storeId: true, status: true },
  })
  const orderNumber = assigned?.number
  const notifyData: Record<string, unknown> = orderNumber
    ? {
        orderNumber,
        storeId: assigned!.storeId,
        type: 'order',
        action: 'assigned',
      }
    : {
        type: 'system',
        source: 'realtime-fcm-test',
      }
  line(
    'notify payload',
    orderNumber
      ? { orderNumber, status: assigned!.status }
      : { type: 'system (no assigned order found)' },
  )

  // 5) Production path: inbox write + best-effort FCM
  const inbox = await notifyRiderInbox({
    riderId: rider.id,
    userId: rider.userId,
    type: orderNumber ? 'order' : 'system',
    title: 'Realtime FCM test',
    body: orderNumber
      ? `Assignment update for ${orderNumber}`
      : 'Backend FCM module live check',
    data: notifyData,
  })
  if (!inbox?.id) fail('notifyRiderInbox', 'no row')
  line('inbox notification', inbox.id)

  // 6) Explicit send (same Firebase Admin path) — invalid token → fail + prune
  const send = await sendRiderPush({
    riderId: rider.id,
    notificationId: inbox.id,
    title: 'Realtime FCM test',
    body: 'Direct Firebase Admin multicast',
    data: notifyData,
  })
  if (send.skipped) fail('sendRiderPush skipped', send)
  line('Firebase send result', send)

  // Allow fire-and-forget from step 5 to settle, then confirm prune
  await new Promise((r) => setTimeout(r, 1000))
  const remaining = await prisma.riderDeviceToken.count({
    where: { riderId: rider.id, token: deviceToken },
  })
  if (remaining !== 0) fail('stale token prune', remaining)
  line('stale token prune', 'cleaned')

  // 7) Rider inbox over live API must include this row
  const notifs = await api('GET', '/rider/notifications', { token: auth })
  if (!notifs.ok) fail('GET /rider/notifications', notifs.data)
  const list = (notifs.data.notifications || []) as Json[]
  const found = list.some((n) => n.id === inbox.id)
  if (!found) fail('inbox API missing test row', { inboxId: inbox.id, count: list.length })
  line('inbox API contains test row', {
    found: true,
    orderAccessible: list.find((n) => n.id === inbox.id)?.orderAccessible ?? null,
  })

  // 8) Clear tokens
  const cleared = await api('DELETE', '/rider/push-token', {
    token: auth,
    body: { all: true },
  })
  if (!cleared.ok) fail('DELETE /rider/push-token', cleared.data)
  line('token clear on logout path', 'ok')

  console.log('\n=== RESULT: FCM module realtime OK ===\n')
  console.log(
    JSON.stringify(
      {
        ok: true,
        projectId: local.projectId,
        api: API,
        rider: email,
        inboxId: inbox.id,
        send,
      },
      null,
      2,
    ),
  )
}

main()
  .catch((err) => {
    console.error('\n=== RESULT: FAILED ===\n')
    console.error(String(err?.message || err))
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
