import type { Prisma } from '@prisma/client'
import { destinationCoordsFromAddressJson } from './pickupVerify.js'

const EARTH_RADIUS_M = 6371000

function toRad(deg: number) {
  return (deg * Math.PI) / 180
}

/** Straight-line meters — never invent traffic or road factors for geofence checks. */
export function straightLineDistanceM(input: {
  fromLat: number
  fromLng: number
  toLat: number
  toLng: number
}) {
  const dLat = toRad(input.toLat - input.fromLat)
  const dLng = toRad(input.toLng - input.fromLng)
  const lat1 = toRad(input.fromLat)
  const lat2 = toRad(input.toLat)
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2
  return Math.round(2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)))
}

export function deliveryGpsMaxMeters() {
  const raw = Number(process.env.DELIVERY_GPS_MAX_METERS || 250)
  return Number.isFinite(raw) && raw > 0 ? raw : 250
}

export function deliveryGpsRequired() {
  return process.env.DELIVERY_GPS_REQUIRED !== '0'
}

export function deliverySignatureRequired() {
  return process.env.DELIVERY_SIGNATURE_REQUIRED !== '0'
}

export function verifyPodGps(input: {
  addressJson: Prisma.JsonValue | null | undefined
  lat: number
  lng: number
}): { ok: boolean; distanceM: number | null; reason?: string } {
  if (!Number.isFinite(input.lat) || !Number.isFinite(input.lng)) {
    return { ok: false, distanceM: null, reason: 'GPS coordinates are required' }
  }
  const dest = destinationCoordsFromAddressJson(input.addressJson)
  if (dest.latitude == null || dest.longitude == null) {
    // No customer coords on file — cannot invent a geofence; capture stays unverified.
    return { ok: false, distanceM: null, reason: 'Customer delivery coordinates are not on file' }
  }
  const distanceM = straightLineDistanceM({
    fromLat: input.lat,
    fromLng: input.lng,
    toLat: dest.latitude,
    toLng: dest.longitude,
  })
  const maxM = deliveryGpsMaxMeters()
  if (distanceM > maxM) {
    return {
      ok: false,
      distanceM,
      reason: `You are about ${distanceM} m from the delivery pin (max ${maxM} m)`,
    }
  }
  return { ok: true, distanceM }
}
