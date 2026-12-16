import type { Prisma } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'

export async function findAssignedRiderForStore(storeId: string) {
  /** Prefer riders with an active duty shift; fall back to online+not-on-break for backward compatibility. */
  const onDuty = {
    storeId,
    active: true,
    approvalStatus: 'approved' as const,
    isOnline: true,
    onBreak: false,
    dutyShifts: { some: { status: 'active' as const } },
  }
  const primaryOnDuty = await prisma.rider.findFirst({
    where: { ...onDuty, isPrimary: true },
    orderBy: { createdAt: 'asc' },
  })
  if (primaryOnDuty) return primaryOnDuty

  const anyOnDuty = await prisma.rider.findFirst({
    where: onDuty,
    orderBy: [{ createdAt: 'asc' }],
  })
  if (anyOnDuty) return anyOnDuty

  const available = {
    storeId,
    active: true,
    approvalStatus: 'approved' as const,
    isOnline: true,
    onBreak: false,
  }
  const primary = await prisma.rider.findFirst({
    where: {
      ...available,
      isPrimary: true,
    },
    orderBy: { createdAt: 'asc' },
  })
  if (primary) return primary

  return prisma.rider.findFirst({
    where: available,
    orderBy: [{ createdAt: 'asc' }],
  })
}

export async function notifyRider(input: {
  riderId: string
  userId?: string | null
  type: string
  title: string
  body: string
  data?: Prisma.InputJsonValue
}) {
  const { notifyRiderInbox } = await import('./notifications.js')
  return notifyRiderInbox(input)
}

export async function requireRiderForUser(userId: string) {
  const rider = await prisma.rider.findFirst({
    where: { userId },
    include: { store: true },
  })
  if (!rider) throw new HttpError(403, 'No rider profile is linked to this account')
  if (rider.approvalStatus === 'pending') {
    throw new HttpError(403, 'Application pending approval.', 'RIDER_PENDING')
  }
  if (rider.approvalStatus === 'rejected') {
    throw new HttpError(
      403,
      rider.rejectedReason
        ? `Application rejected. ${rider.rejectedReason}`
        : 'Application rejected.',
      'RIDER_REJECTED',
    )
  }
  if (!rider.active || !rider.storeId) {
    throw new HttpError(403, 'Account inactive.', 'RIDER_INACTIVE')
  }
  return rider
}

/** Shared include so rider order detail exposes rackLocation + real store map coords. */
export const riderOrderDetailInclude = {
  items: {
    include: {
      product: { select: { imageUrl: true, rackLocation: true, barcode: true } },
    },
  },
  charges: true,
  store: true,
  rider: true,
  customer: { select: { id: true, name: true, phone: true } },
  deliveryProofs: {
    select: {
      id: true,
      kind: true,
      createdAt: true,
      mimeType: true,
      byteSize: true,
      lat: true,
      lng: true,
      gpsVerified: true,
      gpsDistanceM: true,
      note: true,
    },
    orderBy: { createdAt: 'desc' as const },
    take: 20,
  },
} as const

export async function loadRiderOrder(orderNumber: string, riderId: string) {
  const order = await prisma.order.findFirst({
    where: { number: orderNumber, riderId },
    include: riderOrderDetailInclude,
  })
  if (!order) throw new HttpError(404, 'Order not found for this rider')
  return order
}
