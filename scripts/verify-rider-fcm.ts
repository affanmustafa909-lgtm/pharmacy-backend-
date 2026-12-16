/**
 * End-to-end smoke for rider FCM against the running API + local services.
 */
import 'dotenv/config'
import { PrismaClient } from '@prisma/client'
import { notifyRiderInbox } from '../src/services/notifications.js'
import { sendRiderPush } from '../src/services/fcm.js'

const API = process.env.API_BASE || 'http://127.0.0.1:4000'
const prisma = new PrismaClient()

async function json(
  method: string,
  path: string,
  opts: { token?: string; body?: unknown } = {},
) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body == null ? undefined : JSON.stringify(opts.body),
  })
  const text = await res.text()
  let data: unknown = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    data = { raw: text }
  }
  if (!res.ok) {
    throw new Error(`${method} ${path} → ${res.status}: ${JSON.stringify(data)}`)
  }
  return data as Record<string, any>
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(msg)
}

async function main() {
  const report: string[] = []

  const health = await json('GET', '/health')
  assert(health.ok === true, 'health.ok false')
  assert(health.fcm?.configured === true, 'fcm not configured')
  assert(health.fcm?.ready === true, 'fcm not ready')
  assert(health.fcm?.projectId === 'rider-app-hera', 'unexpected projectId')
  report.push(`health: ready project=${health.fcm.projectId}`)

  const pushStatus = await json('GET', '/system/push-status')
  assert(pushStatus.riderFcm?.ready === true, 'push-status not ready')
  report.push('push-status: ready')

  const riderUser = await prisma.user.findFirst({
    where: { role: 'RIDER', email: 'alex.rider@hera.care' },
    include: { riderProfile: true },
  })
  assert(riderUser?.riderProfile, 'seeded alex rider not found — run db:seed')
  const password = process.env.SEED_RIDER_PASSWORD || 'Rider!234'

  const login = await json('POST', '/auth/login', {
    body: { email: riderUser.email, password },
  })
  assert(login.token, 'login did not return token')
  report.push(`login: ${riderUser.email}`)

  const fakeToken = `fcm-verify-${Date.now()}-${'x'.repeat(40)}`
  const registered = await json('POST', '/rider/push-token', {
    token: login.token,
    body: { token: fakeToken, platform: 'android' },
  })
  assert(registered.ok === true, 'push-token register failed')
  report.push(`push-token registered id=${registered.id}`)

  const before = await prisma.riderDeviceToken.count({
    where: { riderId: riderUser.riderProfile.id, token: fakeToken },
  })
  assert(before === 1, 'token row missing after register')

  const row = await notifyRiderInbox({
    riderId: riderUser.riderProfile.id,
    userId: riderUser.id,
    type: 'order',
    title: 'FCM verify',
    body: 'Backend push smoke test',
    data: { orderNumber: 'VERIFY-FCM', type: 'order' },
  })
  assert(row?.id, 'notifyRiderInbox did not create row')
  report.push(`inbox row: ${row.id}`)

  // Give the fire-and-forget notifyRiderInbox push a moment, then assert send path.
  await new Promise((r) => setTimeout(r, 800))

  const sendResult = await sendRiderPush({
    riderId: riderUser.riderProfile.id,
    notificationId: row.id,
    title: 'FCM verify send',
    body: 'Direct sendRiderPush smoke',
    data: { orderNumber: 'VERIFY-FCM', type: 'order' },
  })
  assert(sendResult.skipped !== true, `send skipped: ${(sendResult as any).reason || 'unknown'}`)
  report.push(
    `sendRiderPush: sent=${sendResult.sent} failed=${(sendResult as any).failed ?? 0}`,
  )

  const after = await prisma.riderDeviceToken.count({
    where: { riderId: riderUser.riderProfile.id, token: fakeToken },
  })
  assert(after === 0, 'stale invalid FCM token was not pruned')
  report.push('stale token pruned OK')

  await json('DELETE', '/rider/push-token', {
    token: login.token,
    body: { all: true },
  })
  report.push('logout clear tokens OK')

  console.log(JSON.stringify({ ok: true, report }, null, 2))
}

main()
  .catch((err) => {
    console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }, null, 2))
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
