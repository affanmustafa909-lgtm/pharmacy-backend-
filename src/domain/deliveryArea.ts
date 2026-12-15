import { env } from '../env.js'
import {
  customerCityInDeliveryCities,
  parseDeliveryCities,
} from './pakistanLocation.js'

export const DEFAULT_MAX_DELIVERY_DISTANCE_KM = 30
/** Production defaults to on; set ENFORCE_OUT_OF_CITY=false to disable. Non-prod needs true/1. */
export const ENFORCE_OUT_OF_CITY_BLOCK = env.enforceOutOfCity

export function normalizePlaceName(value?: string | null): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\./g, ' ')
    .replace(/\bcity of\b/g, ' ')
    .replace(/\bcity\b/g, ' ')
    .replace(/\bmetropolitan\b/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function extractCityFromAddress(address?: string | null): string {
  const parts = String(address ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
  if (parts.length >= 2) {
    return parts[1].replace(/\d+/g, '').trim()
  }
  return ''
}

export function resolveStoreCity(store: { city?: string | null; address?: string | null }): string {
  const explicit = String(store.city ?? '').trim()
  if (explicit) return explicit
  return extractCityFromAddress(store.address)
}

export function validateDeliveryCity(input: {
  storeName: string
  storeCity?: string | null
  storeAddress?: string | null
  storeCountry?: string | null
  maxDeliveryDistanceKm?: number | null
  /** Admin-configured Pakistan cities/areas this store delivers to. */
  deliveryCities?: unknown
  customerCity?: string | null
  customerCountry?: string | null
  customerLine?: string | null
  distanceKm?: number | null
}): { allowed: boolean; reason?: string; storeCity: string; maxDistanceKm: number } {
  const storeCity = resolveStoreCity({ city: input.storeCity, address: input.storeAddress })
  const maxDistanceKm =
    input.maxDeliveryDistanceKm != null && input.maxDeliveryDistanceKm > 0
      ? input.maxDeliveryDistanceKm
      : DEFAULT_MAX_DELIVERY_DISTANCE_KM

  const coveredCities = parseDeliveryCities(input.deliveryCities)
  const coveredByCityList = customerCityInDeliveryCities(
    coveredCities,
    input.customerCity,
    input.customerLine,
  )

  // Explicit Admin city/area coverage enables multi-city Pakistan delivery
  // without requiring the customer to be inside the local km radius.
  if (coveredByCityList) {
    return { allowed: true, storeCity, maxDistanceKm }
  }

  const normStoreCountry = normalizePlaceName(input.storeCountry)
  const normCustomerCountry = normalizePlaceName(input.customerCountry)

  if (normStoreCountry && normCustomerCountry && normStoreCountry !== normCustomerCountry) {
    return {
      allowed: false,
      storeCity,
      maxDistanceKm,
      reason: `Sorry, delivery is not available. ${input.storeName} only delivers in ${storeCity || input.storeCountry}, not ${input.customerCountry}.`,
    }
  }

  const normStoreCity = normalizePlaceName(storeCity)
  const rawCustomerCity = String(input.customerCity ?? '').trim()
  const normCustomerCity = normalizePlaceName(rawCustomerCity)

  // When Admin listed specific cities and this city is not among them, block.
  if (coveredCities.length && rawCustomerCity) {
    return {
      allowed: false,
      storeCity,
      maxDistanceKm,
      reason: `Sorry, ${input.storeName} does not deliver to ${rawCustomerCity} yet. Served areas: ${coveredCities.join(', ')}.`,
    }
  }

  if (normStoreCity && normCustomerCity) {
    const matches =
      normStoreCity === normCustomerCity ||
      normCustomerCity.includes(normStoreCity) ||
      normStoreCity.includes(normCustomerCity)
    if (!matches) {
      return {
        allowed: false,
        storeCity,
        maxDistanceKm,
        reason: `Sorry, we cannot take out-of-city orders. ${input.storeName} only delivers within ${storeCity} (selected place is in ${rawCustomerCity}).`,
      }
    }
  }

  if (input.distanceKm != null && Number.isFinite(input.distanceKm) && input.distanceKm > maxDistanceKm) {
    const where = storeCity ? `within ${storeCity}` : 'locally'
    return {
      allowed: false,
      storeCity,
      maxDistanceKm,
      reason: `Sorry, this address is ${input.distanceKm.toFixed(1)} km away, outside ${input.storeName}'s ${maxDistanceKm} km delivery area ${where}.`,
    }
  }

  return { allowed: true, storeCity, maxDistanceKm }
}
