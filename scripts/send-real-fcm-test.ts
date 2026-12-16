/**
 * Sends a real FCM push to the latest registered rider device token.
 */
import 'dotenv/config'
import { PrismaClient } from '@prisma/client'
import { ensureFcmReady, getFcmStatus, sendRiderPush } from '../src/services/fcm.js'
import { notifyRiderInbox } from '../src/services/notifications.js'

const prisma = new PrismaClient()

async function main() {
  await ensureFcmReady()
  const status = getFcmStatus()
  if (!status.ready) {
    throw new Error(`FCM not ready: ${status.disabledReason}`)
  }

  const row = await prisma.riderDeviceToken.findFirst({
    orderBy: { createdAt: 'desc' },
    include: {
      rider: { select: { id: true, name: true, userId: true, user: { select: { email: true } } } },
    },
  })
  if (!row) throw new Error('No rider device tokens registered')
  if (row.token.startsWith('fcm-verify') || row.token.startsWith('realtime-fcm')) {
    throw new Error('Latest token looks like a test stub, not a real device token')
  }

  console.log(
    JSON.stringify(
      {
        fcm: { ready: status.ready, projectId: status.projectId },
        target: {
          rider: row.rider.name,
          email: row.rider.user?.email,
          platform: row.platform,
          tokenLen: row.token.length,
        },
      },
      null,
      2,
    ),
  )

  const inbox = await notifyRiderInbox({
    riderId: row.rider.id,
    userId: row.rider.userId,
    type: 'system',
    title: 'Hera FCM live test',
    body: 'Agar ye phone pe dikhe to Firebase push sahi set hai.',
    data: {
      type: 'system',
      source: 'send-real-fcm-test',
      testedAt: new Date().toISOString(),
    },
  })

  // Explicit send so we can assert Firebase acceptance (inbox also fires best-effort).
  const send = await sendRiderPush({
    riderId: row.rider.id,
    notificationId: inbox.id,
    title: 'Hera FCM live test',
    body: 'Agar ye phone pe dikhe to Firebase push sahi set hai.',
    data: {
      type: 'system',
      source: 'send-real-fcm-test',
      notificationId: inbox.id,
    },
  })

  const stillThere = await prisma.riderDeviceToken.count({
    where: { id: row.id },
  })

  console.log(
    JSON.stringify(
      {
        ok: !send.skipped && (send.sent ?? 0) > 0,
        inboxId: inbox.id,
        send,
        tokenStillRegistered: stillThere === 1,
        note:
          (send.sent ?? 0) > 0
            ? 'Firebase accepted the message. Check the rider phone notification tray.'
            : 'Firebase did not accept — token may be stale or app not registered for this project.',
      },
      null,
      2,
    ),
  )

  if (send.skipped || !(send.sent && send.sent > 0)) {
    process.exitCode = 1
  }
}

main()
  .catch((err) => {
    console.error(JSON.stringify({ ok: false, error: String(err?.message || err) }, null, 2))
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
