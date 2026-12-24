import { isPakistanCoordinate } from '../domain/pakistanLocation.js'
import { normalizePlaceName } from '../domain/deliveryArea.js'

/** Major Pakistan metros — coarse bounding boxes for pin vs typed-city checks (no coordinate mutation). */
const PK_METROS = [
  {
    id: 'karachi',
    label: 'Karachi',
    latMin: 24.55,
    latMax: 25.35,
    lngMin: 66.85,
    lngMax: 67.55,
    names: ['karachi', 'khi', 'lyari', 'clifton', 'defence', 'gulshan'],
  },
  {
    id: 'islamabad',
    label: 'Islamabad / Rawalpindi',
    latMin: 33.35,
    latMax: 33.85,
    lngMin: 72.75,
    lngMax: 73.35,
    names: [
      'islamabad',
      'isb',
      'rawalpindi',
      'pindi',
      'faisal',
      'f-6',
      'f-7',
      'f-8',
      'f-10',
      'f 10',
      'g-6',
      'i-8',
      'bahria',
    ],
  },
  {
    id: 'lahore',
    label: 'Lahore',
    latMin: 31.25,
    latMax: 31.75,
    lngMin: 74.05,
    lngMax: 74.65,
    names: ['lahore', 'lhe', 'gulberg', 'model town'],
  },
  {
    id: 'peshawar',
    label: 'Peshawar',
    latMin: 33.85,
    latMax: 34.15,
    lngMin: 71.35,
    lngMax: 71.75,
    names: ['peshawar', 'pew'],
  },
  {
    id: 'quetta',
    label: 'Quetta',
    latMin: 30.05,
    latMax: 30.35,
    lngMin: 66.85,
    lngMax: 67.15,
    names: ['quetta'],
  },
] as const

export type PakistanMetroId = (typeof PK_METROS)[number]['id']

export function inferPakistanMetroFromCoords(
  lat: number | null | undefined,
  lng: number | null | undefined,
): PakistanMetroId | null {
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) return null
  if (!isPakistanCoordinate(lat, lng)) return null
  for (const metro of PK_METROS) {
    if (lat >= metro.latMin && lat <= metro.latMax && lng >= metro.lngMin && lng <= metro.lngMax) {
      return metro.id
    }
  }
  return null
}

function metroFromNormalizedText(norm: string): PakistanMetroId | null {
  if (!norm) return null
  for (const metro of PK_METROS) {
    if (metro.names.some((name) => norm === name || norm.includes(name) || name.includes(norm))) {
      return metro.id
    }
    if (norm.includes(metro.label.toLowerCase())) return metro.id
  }
  return null
}

/** Infer metro from customer-entered city, area, and address line — never changes GPS. */
export function inferDeclaredPakistanMetro(input: {
  city?: string | null
  area?: string | null
  line?: string | null
}): PakistanMetroId | null {
  const parts = [input.city, input.area, input.line].map((p) => normalizePlaceName(p))
  const combined = parts.filter(Boolean).join(' ')
  const fromCity = metroFromNormalizedText(normalizePlaceName(input.city))
  if (fromCity) return fromCity
  return metroFromNormalizedText(combined)
}

export function metroLabel(id: PakistanMetroId): string {
  return PK_METROS.find((m) => m.id === id)?.label ?? id
}

export function validateAddressTextVsGps(input: {
  city?: string | null
  area?: string | null
  line?: string | null
  lat: number | null | undefined
  lng: number | null | undefined
}): { ok: true } | { ok: false; reason: string; code: 'ADDRESS_GPS_MISMATCH' | 'ADDRESS_GPS_REQUIRED' } {
  const lat = input.lat
  const lng = input.lng
  if (lat == null || lng == null) {
    return {
      ok: false,
      code: 'ADDRESS_GPS_REQUIRED',
      reason:
        'Confirm delivery location on the map. GPS coordinates are required and must match the city you entered.',
    }
  }
  if (!isPakistanCoordinate(lat, lng)) {
    return {
      ok: false,
      code: 'ADDRESS_GPS_MISMATCH',
      reason: 'Delivery map pin must be inside Pakistan. Update the pin or correct the address.',
    }
  }

  const gpsMetro = inferPakistanMetroFromCoords(lat, lng)
  const declaredMetro = inferDeclaredPakistanMetro(input)

  if (gpsMetro && declaredMetro && gpsMetro !== declaredMetro) {
    return {
      ok: false,
      code: 'ADDRESS_GPS_MISMATCH',
      reason: `Delivery map pin is in ${metroLabel(gpsMetro)}, but the address says ${metroLabel(
        declaredMetro,
      )}. Move the pin or fix the city — we do not change coordinates automatically.`,
    }
  }

  return { ok: true }
}

export function validateStoreMetroMatchesDeliveryPin(input: {
  storeLat: number | null | undefined
  storeLng: number | null | undefined
  destLat: number | null | undefined
  destLng: number | null | undefined
  storeName?: string
}): { ok: true } | { ok: false; reason: string; code: 'CROSS_CITY_STORE' } {
  const storeMetro = inferPakistanMetroFromCoords(input.storeLat, input.storeLng)
  const destMetro = inferPakistanMetroFromCoords(input.destLat, input.destLng)
  if (storeMetro && destMetro && storeMetro !== destMetro) {
    const name = input.storeName?.trim() || 'This pharmacy'
    return {
      ok: false,
      code: 'CROSS_CITY_STORE',
      reason: `${name} is in ${metroLabel(storeMetro)} but the delivery pin is in ${metroLabel(
        destMetro,
      )}. Choose a pharmacy near your delivery location.`,
    }
  }
  return { ok: true }
}