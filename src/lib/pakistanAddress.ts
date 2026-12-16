import { isWithinPakistan } from './pakistanBoundary.js'

export const PAKISTAN_REGIONS = [
  'Punjab',
  'Sindh',
  'Khyber Pakhtunkhwa',
  'Balochistan',
  'Islamabad Capital Territory',
  'Gilgit-Baltistan',
  'Azad Jammu & Kashmir',
] as const

export function normalizePakistanRegion(value: string): string | null {
  const normalized = value.trim().toLowerCase()
  return PAKISTAN_REGIONS.find(
    (region) => region.toLowerCase() === normalized,
  ) ?? null
}

export function normalizePakistanPhone(value: string): string | null {
  let digits = value.replace(/\D/g, '')

  if (digits.startsWith('0092')) digits = digits.slice(4)
  else if (digits.startsWith('92')) digits = digits.slice(2)

  if (/^3\d{9}$/.test(digits)) digits = `0${digits}`

  return /^03\d{9}$/.test(digits) ? digits : null
}

export function isPakistanCountry(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  return ['pk', 'pakistan', 'pak'].includes(normalized)
}

export function isEligiblePakistanAddress(address: {
  country: string | null
  state: string | null
  phone: string | null
  latitude: number | null
  longitude: number | null
}): boolean {
  if (!address.country || !isPakistanCountry(address.country)) return false
  if (!address.state || !normalizePakistanRegion(address.state)) return false
  if (!address.phone || !normalizePakistanPhone(address.phone)) return false

  if (address.latitude == null || address.longitude == null) return false

  return isWithinPakistan(address.latitude, address.longitude)
}