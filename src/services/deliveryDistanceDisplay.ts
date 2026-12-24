import type { Prisma } from '@prisma/client'
import { haversineDistanceKm } from './distance.js'
import { destinationCoordsFromAddressJson } from './pickupVerify.js'

/**
 * Distance shown to riders/customers must not use a stale quoted km when destination GPS is missing
 * or when live store→destination coords can be computed.
 */
export function resolveDeliveryDistanceKmForDisplay(input: {
  storedDeliveryDistanceKm: number | null | undefined
  addressJson: Prisma.JsonValue | Prisma.InputJsonValue | null | undefined
  storeLat: number | null | undefined
  storeLng: number | null | undefined
}): number | null {
  const dest = destinationCoordsFromAddressJson(input.addressJson)
  const hasDest = dest.latitude != null && dest.longitude != null
  const hasStore =
    input.storeLat != null &&
    input.storeLng != null &&
    Number.isFinite(input.storeLat) &&
    Number.isFinite(input.storeLng)

  if (!hasDest) {
    return null
  }

  if (hasStore) {
    return haversineDistanceKm({
      fromLat: input.storeLat!,
      fromLng: input.storeLng!,
      toLat: dest.latitude!,
      toLng: dest.longitude!,
    })
  }

  const stored = input.storedDeliveryDistanceKm
  return stored != null && Number.isFinite(stored) ? stored : null
}