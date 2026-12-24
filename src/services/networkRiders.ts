import { prisma } from '../lib/prisma.js'
import { Prisma } from '@prisma/client'
import { HttpError } from '../lib/http.js'

const activeStatuses = ['placed', 'preparing', 'ready_for_pickup', 'collected', 'out_for_delivery'] as const

export function riderOrderCapacity() {
  const configured = Number(process.env.RIDER_MAX_ACTIVE_ORDERS ?? 10)
  return Number.isSafeInteger(configured) && configured > 0 ? configured : 10
}

export async function hasRiderCapacity(riderId: string) {
  const count = await prisma.order.count({ where: {
    riderId, deliveryType: { not: 'pickup' }, status: { in: [...activeStatuses] },
  } })
  return count < riderOrderCapacity()
}

export async function lockAvailableRider(tx: Prisma.TransactionClient, riderId: string, excludeOrderId?: string) {
  await tx.$queryRaw`SELECT id FROM "Rider" WHERE id = ${riderId} FOR UPDATE`
  const rider = await tx.rider.findFirst({
    where: { id: riderId, active: true, approvalStatus: 'approved', isOnline: true, onBreak: false },
  })
  if (!rider) return null
  const count = await tx.order.count({ where: {
    riderId, deliveryType: { not: 'pickup' }, status: { in: [...activeStatuses] },
    ...(excludeOrderId ? { id: { not: excludeOrderId } } : {}),
  } })
  return count < riderOrderCapacity() ? rider : null
}

export async function requireAvailableRider(tx: Prisma.TransactionClient, riderId: string, orderId: string) {
  const rider = await lockAvailableRider(tx, riderId, orderId)
  if (!rider) throw new HttpError(409, 'Rider is unavailable or at capacity', 'RIDER_UNAVAILABLE')
  return rider
}

export async function listAvailableNetworkRiders() {
  const riders = await prisma.rider.findMany({
    where: { active: true, approvalStatus: 'approved', isOnline: true, onBreak: false },
    select: { id: true, name: true, orders: { where: {
      deliveryType: { not: 'pickup' },
      status: { in: ['placed', 'preparing', 'ready_for_pickup', 'collected', 'out_for_delivery'] },
    }, select: { id: true } } },
  })
  return riders.filter((rider) => rider.orders.length < riderOrderCapacity())
    .map(({ id, name, orders }) => ({ id, name, active: true, approvalStatus: 'approved', activeOrderCount: orders.length }))
    .sort((a, b) => a.activeOrderCount - b.activeOrderCount || a.name.localeCompare(b.name))
}
