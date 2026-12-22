import { HttpError } from '../lib/http.js'
import { haversineDistanceKm } from './distance.js'

export type RouteStopInput = {
  id: string
  lat: number
  lng: number
  label?: string
}

export type OptimizedRoute = {
  provider: 'osrm' | 'fallback'
  trafficAware: false
  orderedStopIds: string[]
  distanceKm: number
  durationSec: number
  geometry: { type: 'LineString'; coordinates: Array<[number, number]> } | null
  legs: Array<{
    fromId: string
    toId: string
    distanceKm: number
    durationSec: number
  }>
  warning?: string
}

function routingBase() {
  return (process.env.ROUTING_BASE_URL || 'https://router.project-osrm.org').replace(/\/+$/, '')
}

function assertCoord(lat: number, lng: number, label: string) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    throw new HttpError(400, `Valid GPS coordinates are required for ${label}`)
  }
}

/** Nearest-neighbor order used only when OSRM trip fails — distances still from haversine, never invented traffic. */
function nearestNeighborOrder(origin: RouteStopInput, stops: RouteStopInput[]) {
  const remaining = [...stops]
  const ordered: RouteStopInput[] = []
  let current = origin
  while (remaining.length) {
    let bestIdx = 0
    let bestKm = Number.POSITIVE_INFINITY
    for (let i = 0; i < remaining.length; i += 1) {
      const km = haversineDistanceKm({
        fromLat: current.lat,
        fromLng: current.lng,
        toLat: remaining[i]!.lat,
        toLng: remaining[i]!.lng,
      })
      if (km < bestKm) {
        bestKm = km
        bestIdx = i
      }
    }
    const next = remaining.splice(bestIdx, 1)[0]!
    ordered.push(next)
    current = next
  }
  return ordered
}

function buildLegs(points: RouteStopInput[]) {
  const legs: OptimizedRoute['legs'] = []
  let distanceKm = 0
  let durationSec = 0
  for (let i = 0; i < points.length - 1; i += 1) {
    const from = points[i]!
    const to = points[i + 1]!
    const km = haversineDistanceKm({
      fromLat: from.lat,
      fromLng: from.lng,
      toLat: to.lat,
      toLng: to.lng,
    })
    // ~22 km/h urban bike/scooter heuristic — not traffic data.
    const sec = Math.max(60, Math.round((km / 22) * 3600))
    legs.push({ fromId: from.id, toId: to.id, distanceKm: km, durationSec: sec })
    distanceKm += km
    durationSec += sec
  }
  return {
    distanceKm: Math.round(distanceKm * 100) / 100,
    durationSec,
    legs,
    geometry: null as OptimizedRoute['geometry'],
  }
}

/**
 * Multi-stop optimization via OSRM Trip API.
 * Public OSRM does not provide live traffic — trafficAware is always false.
 * On provider failure, returns nearest-neighbor + haversine legs with an explicit warning.
 */
export async function optimizeDeliveryRoute(input: {
  origin: RouteStopInput
  stops: RouteStopInput[]
}): Promise<OptimizedRoute> {
  assertCoord(input.origin.lat, input.origin.lng, 'origin')
  if (!input.stops.length) throw new HttpError(400, 'Add at least one delivery stop')
  for (const stop of input.stops) {
    assertCoord(stop.lat, stop.lng, stop.label || stop.id)
  }

  const all = [input.origin, ...input.stops]
  const coords = all.map((p) => `${p.lng},${p.lat}`).join(';')
  const url =
    `${routingBase()}/trip/v1/driving/${coords}` +
    '?source=first&roundtrip=false&overview=full&geometries=geojson'

  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(8000),
      headers: { Accept: 'application/json' },
    })
    if (!response.ok) {
      throw new Error(`Routing HTTP ${response.status}`)
    }
    const result = (await response.json()) as {
      code?: string
      message?: string
      trips?: Array<{
        distance?: number
        duration?: number
        geometry?: { type?: string; coordinates?: Array<[number, number]> }
        legs?: Array<{ distance?: number; duration?: number }>
      }>
      waypoints?: Array<{ waypoint_index?: number; trips_index?: number }>
    }
    if (result.code !== 'Ok' || !result.trips?.[0] || !result.waypoints?.length) {
      throw new Error(result.message || 'No trip returned')
    }

    const trip = result.trips[0]!
    // OSRM trip waypoints include origin; order by waypoint_index among stop indices 1..n
    const indexed = result.waypoints
      .map((wp, idx) => ({ idx, order: wp.waypoint_index ?? idx }))
      .sort((a, b) => a.order - b.order)
      .map((row) => all[row.idx]!)

    // Ensure origin first
    if (indexed[0]?.id !== input.origin.id) {
      const withoutOrigin = indexed.filter((p) => p.id !== input.origin.id)
      indexed.splice(0, indexed.length, input.origin, ...withoutOrigin)
    }

    const orderedStops = indexed.slice(1)
    const legs: OptimizedRoute['legs'] = []
    const tripLegs = trip.legs || []
    for (let i = 0; i < indexed.length - 1; i += 1) {
      const leg = tripLegs[i]
      const meters = leg?.distance
      const seconds = leg?.duration
      if (!Number.isFinite(meters) || !Number.isFinite(seconds)) {
        throw new Error('Incomplete leg data')
      }
      legs.push({
        fromId: indexed[i]!.id,
        toId: indexed[i + 1]!.id,
        distanceKm: Math.max(0.1, Math.round((meters! / 1000) * 100) / 100),
        durationSec: Math.max(1, Math.round(seconds!)),
      })
    }

    const geometry =
      trip.geometry?.type === 'LineString' && Array.isArray(trip.geometry.coordinates)
        ? { type: 'LineString' as const, coordinates: trip.geometry.coordinates }
        : null

    return {
      provider: 'osrm',
      trafficAware: false,
      orderedStopIds: orderedStops.map((s) => s.id),
      distanceKm: Math.max(0.1, Math.round(((trip.distance || 0) / 1000) * 100) / 100),
      durationSec: Math.max(1, Math.round(trip.duration || 0)),
      geometry,
      legs,
    }
  } catch (error) {
    const ordered = nearestNeighborOrder(input.origin, input.stops)
    const points = [input.origin, ...ordered]
    const fallback = buildLegs(points)
    return {
      provider: 'fallback',
      trafficAware: false,
      orderedStopIds: ordered.map((s) => s.id),
      distanceKm: fallback.distanceKm,
      durationSec: fallback.durationSec,
      geometry: null,
      legs: fallback.legs,
      warning:
        error instanceof Error
          ? `Routing provider unavailable (${error.message}). Sequence uses nearest-neighbor; distances are road-adjusted haversine, not live traffic.`
          : 'Routing provider unavailable. Sequence uses nearest-neighbor; distances are road-adjusted haversine, not live traffic.',
    }
  }
}
