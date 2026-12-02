import pakistanBoundary from '../data/pakistan-boundary.json'

type Point = [number, number]
type Ring = Point[]
type Polygon = Ring[]
type MultiPolygon = Polygon[]

type BoundaryFeature = {
  geometry: {
    type: 'Polygon' | 'MultiPolygon'
    coordinates: Polygon | MultiPolygon
  }
}

type BoundaryCollection = {
  features: BoundaryFeature[]
}

const boundary = pakistanBoundary as unknown as BoundaryCollection

function pointOnSegment(
  x: number,
  y: number,
  a: Point,
  b: Point,
): boolean {
  const cross = (x - a[0]) * (b[1] - a[1]) - (y - a[1]) * (b[0] - a[0])
  if (Math.abs(cross) > 1e-10) return false

  const dot = (x - a[0]) * (x - b[0]) + (y - a[1]) * (y - b[1])
  return dot <= 1e-10
}

function inRing(lng: number, lat: number, ring: Ring): boolean {
  let inside = false

  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[j]
    const b = ring[i]

    if (pointOnSegment(lng, lat, a, b)) return true

    const intersects =
      (a[1] > lat) !== (b[1] > lat) &&
      lng < ((b[0] - a[0]) * (lat - a[1])) / (b[1] - a[1]) + a[0]

    if (intersects) inside = !inside
  }

  return inside
}

function inPolygon(lng: number, lat: number, polygon: Polygon): boolean {
  const [outer, ...holes] = polygon
  if (!outer || !inRing(lng, lat, outer)) return false
  return !holes.some((hole) => inRing(lng, lat, hole))
}

export function isWithinPakistan(latitude: number, longitude: number): boolean {
  if (
    !Number.isFinite(latitude) ||
    !Number.isFinite(longitude) ||
    latitude < -90 ||
    latitude > 90 ||
    longitude < -180 ||
    longitude > 180
  ) {
    return false
  }

  const geometry = boundary.features[0]?.geometry
  if (!geometry) return false

  const polygons: MultiPolygon =
    geometry.type === 'Polygon'
      ? [geometry.coordinates as Polygon]
      : (geometry.coordinates as MultiPolygon)

  return polygons.some((polygon) => inPolygon(longitude, latitude, polygon))
}

