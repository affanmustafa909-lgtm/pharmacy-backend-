import { prisma } from '../lib/prisma.js'
import { haversineDistanceKm } from './distance.js'
import { getOpsConfig } from './opsConfig.js'
import { findAssignedRiderForStore } from './riders.js'

const ACTIVE_STATUSES = ['placed', 'preparing', 'ready_for_pickup', 'collected', 'out_for_delivery'] as const
/** Distance assumed when a rider has not shared a GPS position yet. */
const UNKNOWN_DISTANCE_KM = 5

export type DispatchCandidate = {
  riderId: string
  name: string
  activeOrders: number
  distanceKm: number | null
  etaMinutes: number
  qualifies: boolean
  reason: string
}

/**
 * Ranks the approved riders of a store using distance to the store, current load and ETA.
 * The rider with the lowest ETA who is inside the configured limits wins.
 */
export async function rankRidersForStore(storeId: string): Promise<DispatchCandidate[]> {
  const config = await getOpsConfig()
  const store = await prisma.store.findUnique({
    where: { id: storeId },
    select: { mapLat: true, mapLng: true },
  })
  const riders = await prisma.rider.findMany({
    where: { storeId, active: true, approvalStatus: 'approved' },
  })
  if (!riders.length) return []

  const loads = await prisma.order.groupBy({
    by: ['riderId'],
    where: { riderId: { in: riders.map((rider) => rider.id) }, status: { in: [...ACTIVE_STATUSES] } },
    _count: { _all: true },
  })
  const loadByRider = new Map(loads.map((row) => [row.riderId, row._count._all]))

  return riders
    .map((rider) => {
      const activeOrders = loadByRider.get(rider.id) ?? 0
      let distanceKm: number | null = null
      if (
        store?.mapLat != null &&
        store.mapLng != null &&
        rider.lastLat != null &&
        rider.lastLng != null
      ) {
        distanceKm = haversineDistanceKm({
          fromLat: rider.lastLat,
          fromLng: rider.lastLng,
          toLat: store.mapLat,
          toLng: store.mapLng,
        })
      }
      const travelKm = distanceKm ?? UNKNOWN_DISTANCE_KM
      const etaMinutes =
        Math.round(
          ((travelKm / Math.max(1, config.dispatchAvgSpeedKmh)) * 60 +
            activeOrders * config.dispatchLoadMinutes) *
            10,
        ) / 10

      let reason = ''
      if (activeOrders >= config.dispatchMaxActiveOrders) reason = 'Too many active orders'
      else if (distanceKm != null && distanceKm > config.dispatchMaxDistanceKm) reason = 'Too far from the store'

      return {
        riderId: rider.id,
        name: rider.name,
        activeOrders,
        distanceKm,
        etaMinutes,
        qualifies: !reason,
        reason,
      }
    })
    .sort((a, b) => Number(b.qualifies) - Number(a.qualifies) || a.etaMinutes - b.etaMinutes)
}

/**
 * Picks the rider for a new delivery order.
 * Falls back to the previous "primary / first approved rider" rule when smart dispatch is off
 * or no rider qualifies, so an order is never left without a candidate when a rider exists.
 */
export async function pickRiderForStore(storeId: string) {
  const config = await getOpsConfig()
  if (config.dispatchEnabled) {
    const ranked = await rankRidersForStore(storeId)
    const best = ranked.find((row) => row.qualifies)
    if (best) {
      const rider = await prisma.rider.findUnique({ where: { id: best.riderId } })
      if (rider) return rider
    }
  }
  return findAssignedRiderForStore(storeId)
}
