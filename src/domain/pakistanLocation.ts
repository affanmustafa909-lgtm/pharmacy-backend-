/** Pakistan approximate bounding box for map pin validation (Admin / catalog). */
export const PAKISTAN_LAT_MIN = 23.6
export const PAKISTAN_LAT_MAX = 37.2
export const PAKISTAN_LNG_MIN = 60.85
export const PAKISTAN_LNG_MAX = 77.15

const FOREIGN_ADDRESS_RE =
  /\b(new\s*york|nyc|brooklyn|queens|manhattan|bronx|united\s*states|\busa\b|\bny\b)\b/i
const US_PHONE_RE = /^\+?1[\s\-.(]|^\(212\)|^\(917\)/i
/** Contiguous US-ish lat band used by legacy NYC demo pins. */
const US_DEMO_LAT_MIN = 24.5
const US_DEMO_LAT_MAX = 49.5
const US_DEMO_LNG_MIN = -125
const US_DEMO_LNG_MAX = -66

export function isPakistanCoordinate(lat: number | null | undefined, lng: number | null | undefined) {
  if (lat == null || lng == null) return false
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false
  return (
    lat >= PAKISTAN_LAT_MIN &&
    lat <= PAKISTAN_LAT_MAX &&
    lng >= PAKISTAN_LNG_MIN &&
    lng <= PAKISTAN_LNG_MAX
  )
}

export function looksLikeForeignDemoStore(store: {
  address?: string | null
  city?: string | null
  country?: string | null
  phone?: string | null
  mapLat?: number | null
  mapLng?: number | null
}) {
  const country = String(store.country ?? '').trim().toLowerCase()
  if (country === 'pakistan' || country === 'pk') {
    // Explicit Pakistan country wins unless coords are clearly US demo.
    if (isPakistanCoordinate(store.mapLat, store.mapLng)) return false
  }
  if (country.includes('united states') || country === 'usa' || country === 'us') return true

  const address = `${store.address ?? ''} ${store.city ?? ''}`
  if (FOREIGN_ADDRESS_RE.test(address)) return true
  if (store.phone && US_PHONE_RE.test(store.phone)) return true

  const lat = store.mapLat
  const lng = store.mapLng
  if (lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng)) {
    if (isPakistanCoordinate(lat, lng)) return false
    if (lat >= US_DEMO_LAT_MIN && lat <= US_DEMO_LAT_MAX && lng >= US_DEMO_LNG_MIN && lng <= US_DEMO_LNG_MAX) {
      return true
    }
  }
  return false
}

/** Customer-facing browse listing: Pakistan pins/country only; no foreign demo rows. */
export function isCustomerListableStore(store: {
  status?: string | null
  address?: string | null
  city?: string | null
  country?: string | null
  phone?: string | null
  mapLat?: number | null
  mapLng?: number | null
}) {
  if (store.status === 'archived') return false
  if (looksLikeForeignDemoStore(store)) return false
  // Require a real Pakistan map pin before showing on the customer listing.
  // Country alone (without coordinates) stays Admin-only until location is set.
  if (isPakistanCoordinate(store.mapLat, store.mapLng)) return true
  return false
}

export function parseDeliveryCities(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
  }
  if (typeof value === 'string') {
    return value
      .split(/[,;/|]+/)
      .map((part) => part.trim())
      .filter(Boolean)
  }
  return []
}

export function customerCityInDeliveryCities(
  deliveryCities: string[],
  customerCity?: string | null,
  customerLine?: string | null,
) {
  const city = String(customerCity ?? '').trim().toLowerCase()
  const line = String(customerLine ?? '').trim().toLowerCase()
  if (!deliveryCities.length) return false
  return deliveryCities.some((entry) => {
    const needle = entry.trim().toLowerCase()
    if (!needle) return false
    // Explicit Admin tokens for confirmed nationwide Pakistan coverage.
    if (
      needle === 'all' ||
      needle === 'nationwide' ||
      needle === 'nationwide pakistan' ||
      needle === 'all pakistan'
    ) {
      return true
    }
    return (
      (city && (city === needle || city.includes(needle) || needle.includes(city))) ||
      (line && line.includes(needle))
    )
  })
}
