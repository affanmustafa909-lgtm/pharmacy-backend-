/** Shared GPS freshness for customer, rider, and admin clients. */

export const STALE_LOCATION_MS = 2 * 60 * 1000

export type LocationFreshness = 'fresh' | 'stale' | 'unavailable'

export function locationFreshness(input: {
  latitude?: number | null
  longitude?: number | null
  recordedAt?: Date | string | null
  now?: number
}): {
  freshness: LocationFreshness
  stale: boolean
  ageMs: number | null
  hasCoords: boolean
} {
  const now = input.now ?? Date.now()
  const recorded =
    input.recordedAt == null
      ? null
      : input.recordedAt instanceof Date
        ? input.recordedAt
        : new Date(input.recordedAt)
  const ageMs =
    recorded && Number.isFinite(recorded.getTime()) ? Math.max(0, now - recorded.getTime()) : null
  const hasCoords =
    input.latitude != null &&
    input.longitude != null &&
    Number.isFinite(input.latitude) &&
    Number.isFinite(input.longitude)

  if (!hasCoords || ageMs == null) {
    return { freshness: 'unavailable', stale: true, ageMs, hasCoords: false }
  }
  if (ageMs > STALE_LOCATION_MS) {
    return { freshness: 'stale', stale: true, ageMs, hasCoords: true }
  }
  return { freshness: 'fresh', stale: false, ageMs, hasCoords: true }
}
