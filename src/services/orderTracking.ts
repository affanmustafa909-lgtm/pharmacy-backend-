import type { OrderActivity, Rider, Store } from '@prisma/client'

/** Rider GPS is fresh if updated within this window (matches ~poll + latency). */
export const RIDER_LOCATION_FRESH_MS = 90_000

export type RiderFreshness = 'fresh' | 'stale' | 'unavailable'

export function classifyRiderLocation(rider: {
  lastLatitude?: number | null
  lastLongitude?: number | null
  lastLocationAt?: Date | null
} | null | undefined, now = Date.now()) {
  const latitude = rider?.lastLatitude ?? null
  const longitude = rider?.lastLongitude ?? null
  const recordedAt = rider?.lastLocationAt ?? null
  const hasCoords =
    latitude != null &&
    longitude != null &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude)

  if (!hasCoords || !recordedAt) {
    return {
      latitude: null as number | null,
      longitude: null as number | null,
      recordedAt: null as string | null,
      stale: true,
      freshness: 'unavailable' as RiderFreshness,
      ageMs: null as number | null,
    }
  }

  const ageMs = Math.max(0, now - recordedAt.getTime())
  const fresh = ageMs <= RIDER_LOCATION_FRESH_MS
  return {
    latitude,
    longitude,
    recordedAt: recordedAt.toISOString(),
    stale: !fresh,
    freshness: (fresh ? 'fresh' : 'stale') as RiderFreshness,
    ageMs,
  }
}

export function mapOrderTrackingPayload(order: {
  number: string
  status: string
  deliveryType: string
  addressLine: string
  recipientName?: string | null
  recipientPhone?: string | null
  createdAt: Date
  riderId?: string | null
  store: Pick<Store, 'id' | 'name' | 'address' | 'mapLat' | 'mapLng'>
  rider?: (Pick<
    Rider,
    'id' | 'name' | 'phone' | 'vehicle' | 'lastLatitude' | 'lastLongitude' | 'lastLocationAt'
  > & { user?: { profilePhoto?: string | null } | null }) | null
  activities?: Array<Pick<OrderActivity, 'id' | 'label' | 'detail' | 'createdAt'>>
}) {
  const activities = (order.activities ?? [])
    .slice()
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .map((row) => ({
      id: row.id,
      label: row.label,
      detail: row.detail,
      at: row.createdAt.toISOString(),
    }))

  const deliveredActivity = [...activities].reverse().find((row) =>
    /delivered|collected/i.test(row.label),
  )
  const deliveredAt =
    order.status === 'delivered' || order.status === 'collected'
      ? deliveredActivity?.at ?? order.createdAt.toISOString()
      : null

  const location = classifyRiderLocation(order.rider)

  return {
    orderNumber: order.number,
    status: order.status,
    deliveryType: order.deliveryType,
    addressLine: order.addressLine,
    recipientName: String(order.recipientName ?? '').trim() || null,
    recipientPhone: String(order.recipientPhone ?? '').trim() || null,
    createdAt: order.createdAt.toISOString(),
    deliveredAt,
    assignmentStatus: order.riderId ? ('assigned' as const) : ('unassigned' as const),
    activities,
    rider: order.rider
      ? {
          id: order.rider.id,
          name: order.rider.name,
          phone: order.rider.phone,
          vehicle: order.rider.vehicle,
          profilePhoto: order.rider.user?.profilePhoto ?? null,
          latitude: location.latitude,
          longitude: location.longitude,
          recordedAt: location.recordedAt,
          stale: location.stale,
          freshness: location.freshness,
          ageMs: location.ageMs,
        }
      : null,
    store: {
      id: order.store.id,
      name: order.store.name,
      address: order.store.address,
      latitude: order.store.mapLat,
      longitude: order.store.mapLng,
    },
  }
}
