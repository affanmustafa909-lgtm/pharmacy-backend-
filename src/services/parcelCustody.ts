import { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { HttpError } from '../lib/http.js'
import { assertPickupVerifiedForRider } from './pickupVerify.js'
import { requireAvailableRider } from './networkRiders.js'

type Tx = Prisma.TransactionClient

// All parcel mutations serialize on the order row, including pickup and transfer.
export async function lockParcelOrder(tx: Tx, orderId: string) {
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`
  const order = await tx.order.findUnique({ where: { id: orderId } })
  if (!order) throw new HttpError(404, 'Order not found')
  return order
}

export async function recordParcelPickup(tx: Tx, orderId: string, riderId: string) {
  const order = await lockParcelOrder(tx, orderId)
  const existing = await tx.deliveryParcel.findUnique({ where: { orderId } })
  const legacyRecovery = existing?.state === 'assigned_unverified' &&
    existing.currentRiderId === null && existing.pickedUpAt === null && order.status === 'out_for_delivery'
  if (order.riderId !== riderId || (!legacyRecovery && !['preparing', 'ready_for_pickup'].includes(order.status))) {
    throw new HttpError(409, 'Order is no longer available for pickup')
  }
  assertPickupVerifiedForRider(order, riderId, legacyRecovery ? existing.createdAt : undefined)
  if (existing && !legacyRecovery && (existing.state !== 'at_pharmacy' || existing.currentRiderId || existing.pickedUpAt)) {
    throw new HttpError(409, 'Parcel already collected')
  }
  const now = new Date()
  const parcel = await tx.deliveryParcel.upsert({
    where: { orderId },
    create: { orderId, currentRiderId: riderId, state: 'in_transit', pickedUpAt: now },
    update: { currentRiderId: riderId, state: 'in_transit', pickedUpAt: now },
  })
  await tx.parcelCustodyEvent.create({ data: { parcelId: parcel.id, kind: 'pickup', toRiderId: riderId } })
  await tx.order.update({ where: { id: orderId }, data: { status: 'out_for_delivery' } })
}

async function assertActiveParcelCustody(tx: Tx, parcel: {
  id: string; state: string; currentRiderId: string | null; pickedUpAt: Date | null
}, assignedRiderId: string | null, riderId?: string) {
  if (parcel.state !== 'in_transit' || !parcel.currentRiderId || !parcel.pickedUpAt ||
      parcel.currentRiderId !== assignedRiderId || (riderId && parcel.currentRiderId !== riderId)) {
    throw new HttpError(409, 'Confirmed parcel custody is required', 'PARCEL_CUSTODY_REQUIRED')
  }
  const pickup = await tx.parcelCustodyEvent.findFirst({ where: { parcelId: parcel.id, kind: 'pickup' }, select: { id: true } })
  if (!pickup) throw new HttpError(409, 'Confirmed parcel pickup is required', 'PARCEL_CUSTODY_REQUIRED')
}

export async function closeParcel(tx: Tx, orderId: string, kind: 'delivered' | 'returned', riderId?: string) {
  const order = await lockParcelOrder(tx, orderId)
  const parcel = await tx.deliveryParcel.findUnique({ where: { orderId } })
  if (!parcel) throw new HttpError(409, 'Confirmed parcel custody is required', 'PARCEL_CUSTODY_REQUIRED')
  await assertActiveParcelCustody(tx, parcel, order.riderId, riderId)
  await tx.parcelHandover.updateMany({ where: { parcelId: parcel.id, status: 'pending' }, data: { status: 'cancelled' } })
  await tx.deliveryParcel.update({ where: { id: parcel.id }, data: { state: kind, currentRiderId: null, closedAt: new Date() } })
  await tx.parcelCustodyEvent.create({ data: { parcelId: parcel.id, kind, fromRiderId: parcel.currentRiderId } })
  void order
}

export async function requestParcelHandover(orderId: string, riderId: string, toRiderId: string, reason: string) {
  return prisma.$transaction(async (tx) => {
    const order = await lockParcelOrder(tx, orderId)
    const parcel = await tx.deliveryParcel.findUnique({ where: { orderId } })
    if (!parcel || parcel.state !== 'in_transit' || parcel.currentRiderId !== riderId || order.riderId !== riderId) {
      throw new HttpError(409, 'You do not hold this parcel')
    }
    await assertActiveParcelCustody(tx, parcel, order.riderId, riderId)
    if (riderId === toRiderId) throw new HttpError(400, 'Choose a different rider')
    const target = await tx.rider.findFirst({ where: { id: toRiderId, active: true, approvalStatus: 'approved', isOnline: true, onBreak: false } })
    if (!target) throw new HttpError(400, 'Receiving rider is unavailable')
    await requireAvailableRider(tx, toRiderId, order.id)
    const pending = await tx.parcelHandover.findFirst({ where: { parcelId: parcel.id, status: 'pending' } })
    if (pending) {
      if (pending.toRiderId === toRiderId && pending.reason === reason) return { transfer: pending, created: false }
      throw new HttpError(409, 'A handover is already pending')
    }
    const now = new Date()
    const transfer = await tx.parcelHandover.create({
      data: { parcelId: parcel.id, fromRiderId: riderId, toRiderId, reason, fromConfirmedAt: now },
    })
    await tx.parcelCustodyEvent.create({ data: { parcelId: parcel.id, kind: 'handover_requested', fromRiderId: riderId, toRiderId, reason } })
    return { transfer, created: true }
  })
}

export async function acceptParcelHandover(handoverId: string, riderId: string) {
  const initial = await prisma.parcelHandover.findUnique({ where: { id: handoverId }, include: { parcel: true } })
  if (!initial || initial.toRiderId !== riderId) throw new HttpError(404, 'Handover not found')
  return prisma.$transaction(async (tx) => {
    const order = await lockParcelOrder(tx, initial.parcel.orderId)
    const transfer = await tx.parcelHandover.findUniqueOrThrow({ where: { id: handoverId } })
    if (transfer.status === 'completed') return transfer
    const parcel = await tx.deliveryParcel.findUniqueOrThrow({ where: { id: transfer.parcelId } })
    if (transfer.status !== 'pending' || !transfer.fromConfirmedAt || parcel.state !== 'in_transit' ||
        parcel.currentRiderId !== transfer.fromRiderId || order.riderId !== transfer.fromRiderId) {
      throw new HttpError(409, 'Handover is no longer available')
    }
    await assertActiveParcelCustody(tx, parcel, order.riderId, transfer.fromRiderId)
    await requireAvailableRider(tx, riderId, order.id)
    const now = new Date()
    await tx.deliveryParcel.update({ where: { id: parcel.id }, data: { currentRiderId: riderId } })
    await tx.order.update({ where: { id: order.id }, data: { riderId } })
    await tx.parcelCustodyEvent.create({ data: { parcelId: parcel.id, kind: 'handover_completed', fromRiderId: transfer.fromRiderId, toRiderId: riderId, reason: transfer.reason } })
    return tx.parcelHandover.update({ where: { id: transfer.id }, data: { status: 'completed', toConfirmedAt: now, completedAt: now } })
  })
}

export async function cancelParcelHandover(handoverId: string, riderId: string) {
  const initial = await prisma.parcelHandover.findUnique({ where: { id: handoverId }, include: { parcel: true } })
  if (!initial || (initial.fromRiderId !== riderId && initial.toRiderId !== riderId)) {
    throw new HttpError(404, 'Handover not found')
  }
  return prisma.$transaction(async (tx) => {
    await lockParcelOrder(tx, initial.parcel.orderId)
    const transfer = await tx.parcelHandover.findUniqueOrThrow({ where: { id: handoverId } })
    if (transfer.status === 'cancelled' || transfer.status === 'rejected') return transfer
    if (transfer.status !== 'pending') throw new HttpError(409, 'Handover is no longer available')
    const status = transfer.fromRiderId === riderId ? 'cancelled' : 'rejected'
    await tx.parcelCustodyEvent.create({ data: {
      parcelId: transfer.parcelId, kind: `handover_${status}`,
      fromRiderId: transfer.fromRiderId, toRiderId: transfer.toRiderId,
      reason: status === 'cancelled' ? 'Cancelled by sending rider' : 'Declined by receiving rider',
    } })
    return tx.parcelHandover.update({ where: { id: handoverId }, data: { status } })
  })
}
