import type { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { sendRiderPush } from './fcm.js'

export async function notifyCustomer(input: {
  customerId: string
  type: string
  title: string
  body: string
  data?: Prisma.InputJsonValue
}) {
  return prisma.customerNotification.create({
    data: {
      customerId: input.customerId,
      type: input.type,
      title: input.title,
      body: input.body,
      data: input.data ?? {},
    },
  })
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

  const dataObject =
    input.data && typeof input.data === 'object' && !Array.isArray(input.data)
      ? (input.data as Record<string, unknown>)
      : {}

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
