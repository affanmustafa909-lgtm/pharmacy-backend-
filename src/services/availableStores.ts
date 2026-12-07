import {
  DEFAULT_MAX_DELIVERY_DISTANCE_KM,
  validateDeliveryCity,
} from '../domain/deliveryArea.js'
import { prisma } from '../lib/prisma.js'
import { getDeliveryDistanceKm } from './distance.js'
import { formatAddressLine } from './geocode.js'

type StoreRow = {
  id: string
  code: string
  name: string
  address: string
  city: string
  country: string
  deliveryCities?: unknown
  maxDeliveryDistanceKm: number | null
  openUntil: string
  rating: number
  phone: string
  pharmacist: string
  mapLat: number | null
  mapLng: number | null
  chargeRules: Array<{
    id: string
    label: string
    mode: string
    amount: number | string | { toString(): string }
    deliveryType: string | null
    minDistanceKm: number | null
    maxDistanceKm: number | null
    perKmRate: number | string | { toString(): string } | null
  }>
}

export type AvailableStoreContext = {
  customerId?: string
  addressId?: string
  latitude?: number | null
  longitude?: number | null
  city?: string | null
  country?: string | null
  line?: string | null
}

/**
 * Pure delivery-range decision used by catalog browse listing.
 * Out-of-range stores stay visible with available=false so "open" status
 * (Admin isOpen / orderEligible) is not confused with delivery reachability.
 */
export function decideStoreDeliveryAvailability(input: {
  storeName: string
  storeCity: string
  storeAddress: string
  storeCountry: string
  deliveryCities?: unknown
  maxDeliveryDistanceKm: number | null
  customerCity?: string | null
  customerCountry?: string | null
  customerLine?: string | null
  distanceKm: number | null
}): { available: boolean; maxDistanceKm: number; reason?: string } {
  const area = validateDeliveryCity({
    storeName: input.storeName,
    storeCity: input.storeCity,
    storeAddress: input.storeAddress,
    storeCountry: input.storeCountry,
    deliveryCities: input.deliveryCities,
    maxDeliveryDistanceKm: input.maxDeliveryDistanceKm ?? DEFAULT_MAX_DELIVERY_DISTANCE_KM,
    customerCity: input.customerCity,
    customerCountry: input.customerCountry,
    customerLine: input.customerLine,
    distanceKm: input.distanceKm,
  })

  return {
    available: area.allowed,
    maxDistanceKm: area.maxDistanceKm,
    reason: area.allowed ? undefined : area.reason || 'Outside delivery area',
  }
}

async function resolveCustomerLocation(input: AvailableStoreContext) {
  if (input.addressId && input.customerId) {
    const address = await prisma.customerAddress.findFirst({
      where: { id: input.addressId, customerId: input.customerId },
    })
    if (address) {
      return {
        latitude: address.latitude,
        longitude: address.longitude,
        city: address.city || null,
        country: address.country || null,
        line: formatAddressLine({
          street: address.street,
          subCity: address.subCity,
          city: address.city,
          state: address.state,
          postalCode: address.postalCode,
          country: address.country,
          fallback: address.line,
        }),
      }
    }
  }

  if (input.customerId && (input.latitude == null || input.longitude == null)) {
    const fallback = await prisma.customerAddress.findFirst({
      where: { customerId: input.customerId },
      orderBy: [{ isDefault: 'desc' }, { id: 'asc' }],
    })
    if (fallback) {
      return {
        latitude: fallback.latitude,
        longitude: fallback.longitude,
        city: fallback.city || null,
        country: fallback.country || null,
        line: formatAddressLine({
          street: fallback.street,
          subCity: fallback.subCity,
          city: fallback.city,
          state: fallback.state,
          postalCode: fallback.postalCode,
          country: fallback.country,
          fallback: fallback.line,
        }),
      }
    }
  }

  return {
    latitude: input.latitude ?? null,
    longitude: input.longitude ?? null,
    city: input.city ?? null,
    country: input.country ?? null,
    line: input.line ?? null,
  }
}

export async function filterStoresAvailableToCustomer(
  stores: StoreRow[],
  input: AvailableStoreContext,
): Promise<Array<StoreRow & { deliveryDistanceKm: number | null; available: boolean }>> {
  const location = await resolveCustomerLocation(input)
  const hasCoords =
    location.latitude != null &&
    location.longitude != null &&
    Number.isFinite(location.latitude) &&
    Number.isFinite(location.longitude)

  // Without a delivery place, browse all known stores (open/closed shown via
  // orderEligible separately). Prefer filtering strictly when we know where
  // the customer is — but never hide open stores from the browse list.
  if (!hasCoords && !location.city && !location.line) {
    return stores.map((store) => ({ ...store, deliveryDistanceKm: null, available: true }))
  }

  const results: Array<StoreRow & { deliveryDistanceKm: number | null; available: boolean }> = []

  for (const store of stores) {
    let distanceKm: number | null = null

    if (hasCoords && store.mapLat != null && store.mapLng != null) {
      try {
        distanceKm = await getDeliveryDistanceKm({
          fromLat: store.mapLat,
          fromLng: store.mapLng,
          toLat: location.latitude!,
          toLng: location.longitude!,
        })
      } catch {
        distanceKm = null
      }
    }

    const decision = decideStoreDeliveryAvailability({
      storeName: store.name,
      storeCity: store.city,
      storeAddress: store.address,
      storeCountry: store.country,
      deliveryCities: store.deliveryCities,
      maxDeliveryDistanceKm: store.maxDeliveryDistanceKm,
      customerCity: location.city,
      customerCountry: location.country,
      customerLine: location.line,
      distanceKm,
    })

    results.push({
      ...store,
      deliveryDistanceKm: distanceKm,
      available: decision.available,
    })
  }

  return results.sort((a, b) => {
    // Deliverable stores first, then nearest, then name.
    if (a.available !== b.available) return a.available ? -1 : 1
    const da = a.deliveryDistanceKm ?? Number.POSITIVE_INFINITY
    const db = b.deliveryDistanceKm ?? Number.POSITIVE_INFINITY
    if (da !== db) return da - db
    return a.name.localeCompare(b.name)
  })
}
