import { haversineDistanceKm } from './distance.js'

type Point = { lat: number; lng: number }
export type MarketplaceDelivery = {
  orderNumber: string
  deliveryGroupId: string | null
  storeId: string
  storeName: string
  storeAddress: string
  storePoint: Point | null
  destination: Point
  address: string
  needsPickup: boolean
}

type MarketplaceStop = Point & {
  id: string
  kind: 'pickup' | 'delivery'
  label: string
  orderNumbers: string[]
  requires: string[]
}

// Group parcels at the same pharmacy and deliveries at the same address.
// A delivery becomes eligible only after every required pharmacy pickup.
export function planMarketplaceRoute(origin: Point, orders: MarketplaceDelivery[]) {
  const pickups = new Map<string, MarketplaceStop>()
  const deliveries = new Map<string, MarketplaceStop>()
  for (const order of orders) {
    if (order.needsPickup && (!order.storePoint || !Number.isFinite(order.storePoint.lat) ||
      !Number.isFinite(order.storePoint.lng) || Math.abs(order.storePoint.lat) > 90 || Math.abs(order.storePoint.lng) > 180)) {
      return { stops: [], distanceKm: 0, durationSec: 0, unavailableReason: `Pharmacy GPS missing for ${order.storeName}` }
    }
    const pickupId = `pickup:${order.storeId}`
    if (order.needsPickup && order.storePoint) {
      const pickup = pickups.get(pickupId) ?? {
        id: pickupId, kind: 'pickup' as const, ...order.storePoint,
        label: `${order.storeName} · ${order.storeAddress}`, orderNumbers: [], requires: [],
      }
      pickup.orderNumbers.push(order.orderNumber)
      pickups.set(pickupId, pickup)
    }
    // Only consolidate sub-orders from the same checkout and destination.
    const destinationKey = JSON.stringify([
      order.deliveryGroupId || order.orderNumber,
      order.destination.lat, order.destination.lng, order.address.trim().toLowerCase(),
    ])
    const delivery = deliveries.get(destinationKey) ?? {
      id: `delivery:${deliveries.size}`, kind: 'delivery' as const, ...order.destination,
      label: order.address, orderNumbers: [], requires: [],
    }
    delivery.orderNumbers.push(order.orderNumber)
    if (order.needsPickup && !delivery.requires.includes(pickupId)) delivery.requires.push(pickupId)
    deliveries.set(destinationKey, delivery)
  }
  const remaining = [...pickups.values(), ...deliveries.values()]
  const completed = new Set<string>()
  const stops: Array<Omit<MarketplaceStop, 'requires'> & { sequence: number; legKm: number; legSeconds: number }> = []
  let current = origin
  let distanceKm = 0
  let durationSec = 0
  while (remaining.length) {
    const candidates = remaining.filter((stop) => stop.requires.every((id) => completed.has(id)))
    const distance = (stop: Point) => haversineDistanceKm({
      fromLat: current.lat, fromLng: current.lng, toLat: stop.lat, toLng: stop.lng,
    })
    candidates.sort((a, b) => distance(a) - distance(b) || a.id.localeCompare(b.id))
    const next = candidates[0]!
    const km = distance(next)
    const seconds = Math.max(60, Math.round(km / 22 * 3600))
    const { requires: _requires, ...stop } = next
    stops.push({ ...stop, sequence: stops.length + 1, legKm: Math.round(km * 100) / 100, legSeconds: seconds })
    distanceKm += km
    durationSec += seconds
    completed.add(next.id)
    remaining.splice(remaining.indexOf(next), 1)
    current = next
  }
  return { stops, distanceKm: Math.round(distanceKm * 100) / 100, durationSec, unavailableReason: null }
}
