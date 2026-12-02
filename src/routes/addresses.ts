import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { isWithinPakistan } from '../lib/pakistanBoundary.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import {
  formatAddressLine as formatStructuredLine,
  geocodeStructuredAddress,
  reverseGeocode,
  searchPlaces,
} from '../services/geocode.js'
import { formatAddressLine as formatCustomerLine } from '../services/deliveryAddress.js'

const addressInput = z.object({
  label: z.string().trim().min(1).max(40),
  line: z.string().trim().max(240).optional(),
  recipientName: z.string().trim().max(80).optional(),
  houseNo: z.string().trim().max(40).optional(),
  street: z.string().trim().max(120).optional(),
  area: z.string().trim().max(80).optional(),
  subCity: z.string().trim().max(80).optional(),
  city: z.string().trim().max(80).optional(),
  state: z.string().trim().max(80).optional(),
  country: z.string().trim().max(80).optional(),
  postalCode: z.string().trim().max(24).optional(),
  landmark: z.string().trim().max(120).optional(),
  phone: z.string().trim().max(32).optional(),
  deliveryInstructions: z.string().trim().max(240).optional(),
  latitude: z.number().min(-90).max(90).nullable().optional(),
  longitude: z.number().min(-180).max(180).nullable().optional(),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
  isDefault: z.boolean().optional(),
})

type AddressRow = {
  id: string
  label: string
  line: string
  recipientName: string
  houseNo: string
  street: string
  subCity: string
  city: string
  state: string
  country: string
  postalCode: string
  landmark: string
  phone: string
  deliveryInstructions: string
  latitude: number | null
  longitude: number | null
  isDefault: boolean
}

function mapAddress(item: AddressRow) {
  return {
    id: item.id,
    label: item.label,
    line: item.line,
    recipientName: item.recipientName,
    houseNo: item.houseNo,
    street: item.street,
    area: item.subCity,
    subCity: item.subCity,
    city: item.city,
    state: item.state,
    country: item.country,
    postalCode: item.postalCode,
    landmark: item.landmark,
    phone: item.phone,
    deliveryInstructions: item.deliveryInstructions,
    latitude: item.latitude,
    longitude: item.longitude,
    lat: item.latitude,
    lng: item.longitude,
    isDefault: item.isDefault,
  }
}

const PAKISTAN_REGIONS = [
  'Punjab',
  'Sindh',
  'Khyber Pakhtunkhwa',
  'Balochistan',
  'Islamabad Capital Territory',
  'Gilgit-Baltistan',
  'Azad Jammu & Kashmir',
] as const

function normalizePakistanRegion(value: string): string | null {
  const normalized = value.trim().toLowerCase()
  return PAKISTAN_REGIONS.find((region) => region.toLowerCase() === normalized) ?? null
}

function normalizePakistanPhone(value: string): string | null {
  let digits = value.replace(/\D/g, '')
  if (digits.startsWith('0092')) digits = digits.slice(2)
  if (digits.startsWith('92')) digits = digits.slice(2)
  if (/^3\d{9}$/.test(digits)) digits = `0${digits}`
  return /^03\d{9}$/.test(digits) ? digits : null
}

function isPakistanCountry(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  return !normalized || ['pk', 'pakistan', 'pak'].includes(normalized)
}

function isPakistanPlace(place: { country?: string; latitude: number; longitude: number }): boolean {
  return Boolean(
    place.country?.trim().toLowerCase() === 'pakistan' &&
    isWithinPakistan(place.latitude, place.longitude),
  )
}

function resolveCoords(body: z.infer<typeof addressInput>) {
  const latitude = body.latitude ?? body.lat ?? null
  const longitude = body.longitude ?? body.lng ?? null
  return { latitude, longitude }
}

/** When the pin is inside Karachi metro, keep city usable for delivery-area matching. */
function normalizeCityForPin(city: string, latitude: number | null, longitude: number | null) {
  if (latitude == null || longitude == null) return city
  const inKarachi = latitude >= 24.7 && latitude <= 25.2 && longitude >= 66.8 && longitude <= 67.4
  if (!inKarachi) return city
  const trimmed = city.trim()
  if (!trimmed || trimmed.length < 3 || !/karachi/i.test(trimmed)) {
    return 'Karachi'
  }
  return city
}

export const addressRouter = Router()
addressRouter.use(requireAuth, requireRole('CUSTOMER'))

addressRouter.get('/search', async (req, res, next) => {
  try {
    const q = String(req.query.q ?? '').trim()
    if (q.length < 2) {
      res.json({ places: [] })
      return
    }
    const results = await searchPlaces(q, 12, { countryCodes: 'pk' })
    const places = results.filter((place) => isPakistanPlace(place))
    res.json({ places: places.slice(0, 6) })
  } catch (error) {
    next(error)
  }
})

addressRouter.get('/reverse', async (req, res, next) => {
  try {
    const lat = Number(req.query.lat)
    const lng = Number(req.query.lng)
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      throw new HttpError(400, 'Valid latitude and longitude are required')
    }
    if (!isWithinPakistan(lat, lng)) {
      throw new HttpError(400, 'Delivery locations must be within Pakistan')
    }
    const result = await reverseGeocode(lat, lng)
    const place = result && isPakistanPlace(result) ? result : null
    res.json({ place })
  } catch (error) {
    next(error)
  }
})

addressRouter.get('/mine', async (req, res) => {
  const addresses = await prisma.customerAddress.findMany({
    where: { customerId: req.user!.id },
    orderBy: [{ isDefault: 'desc' }, { label: 'asc' }],
  })
  res.json({
    addresses: addresses.map(mapAddress),
  })
})

addressRouter.post('/', async (req, res, next) => {
  try {
    const body = addressInput.parse(req.body)
    let { latitude, longitude } = resolveCoords(body)

    if ((latitude == null) !== (longitude == null)) {
      throw new HttpError(400, 'Latitude and longitude must be provided together')
    }

    const recipientName = body.recipientName ?? ''
    const houseNo = body.houseNo ?? ''
    let street = body.street ?? ''
    let subCity = body.area ?? body.subCity ?? ''
    let city = body.city ?? ''
    let state = body.state ?? ''
    let country = body.country ?? ''
    let postalCode = body.postalCode ?? ''
    const landmark = body.landmark ?? ''
    const normalizedPhone = normalizePakistanPhone(body.phone ?? '')
    if (!normalizedPhone) {
      throw new HttpError(400, 'Enter a valid Pakistani mobile number')
    }
    const phone = normalizedPhone
    const deliveryInstructions = body.deliveryInstructions ?? ''
    city = normalizeCityForPin(city, latitude, longitude)
    if (!isPakistanCountry(body.country ?? '')) {
      throw new HttpError(400, 'Delivery addresses are only supported in Pakistan')
    }
    country = 'Pakistan'
    if (latitude != null && longitude != null && !isWithinPakistan(latitude, longitude)) {
      throw new HttpError(400, 'Delivery locations must be within Pakistan')
    }
    if (city === 'Karachi' && !country.trim()) country = 'Pakistan'

    const composedLine =
      formatCustomerLine({
        houseNo,
        street,
        area: subCity,
        city,
        landmark,
        line: body.line,
      }) ||
      formatStructuredLine({
        street,
        subCity,
        city,
        state,
        postalCode,
        country,
        fallback: body.line,
      })

    if (!composedLine) {
      throw new HttpError(400, 'Enter a street, area, city, or full address')
    }

    if (latitude == null || longitude == null) {
      const geocoded = await geocodeStructuredAddress({
        street: [houseNo, street].filter(Boolean).join(' '),
        subCity,
        city,
        state,
        postalCode,
        country,
        line: composedLine,
      })
      if (geocoded) {
        if (!isPakistanPlace(geocoded)) {
          throw new HttpError(400, 'Address could not be verified within Pakistan')
        }
        latitude = geocoded.latitude
        longitude = geocoded.longitude
        // Only fill blank structured fields for routing â€” never overwrite user text.
        if (!street) street = geocoded.street
        if (!subCity) subCity = geocoded.subCity
        if (!city) city = geocoded.city
        if (!state) state = geocoded.state
        if (!country) country = geocoded.country
        if (!postalCode) postalCode = geocoded.postalCode
      }
    } else if (!houseNo && !street && !subCity && !city) {
      // Pin-only save with no typed address: reverse-geocode for English labels.
      const reversed = await reverseGeocode(latitude, longitude)
      if (reversed) {
        if (!isPakistanPlace(reversed)) {
          throw new HttpError(400, 'Map location could not be verified within Pakistan')
        }
        if (!street) street = reversed.street
        if (!subCity) subCity = reversed.subCity
        if (!city) city = reversed.city
        if (!state) state = reversed.state
        if (!country) country = reversed.country
        if (!postalCode) postalCode = reversed.postalCode
      }
    }

    if (latitude == null || longitude == null || !isWithinPakistan(latitude, longitude)) {
      throw new HttpError(400, 'A verified map location within Pakistan is required')
    }
    const normalizedRegion = normalizePakistanRegion(state)
    if (!normalizedRegion) {
      throw new HttpError(400, 'Select a valid Pakistan province or region')
    }
    state = normalizedRegion
    const finalLine =
      formatCustomerLine({
        houseNo,
        street,
        area: subCity,
        city,
        landmark,
        line: composedLine,
      }) || composedLine

    const count = await prisma.customerAddress.count({
      where: { customerId: req.user!.id },
    })

    const created = await prisma.customerAddress.create({
      data: {
        customerId: req.user!.id,
        label: body.label,
        line: finalLine,
        recipientName,
        houseNo,
        street,
        subCity,
        city,
        state,
        country,
        postalCode,
        landmark,
        phone,
        deliveryInstructions,
        latitude,
        longitude,
        isDefault: body.isDefault ?? count === 0,
      },
    })

    if (created.isDefault) {
      await prisma.customerAddress.updateMany({
        where: { customerId: req.user!.id, NOT: { id: created.id } },
        data: { isDefault: false },
      })
    }

    res.status(201).json(mapAddress(created))
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Check the address') : error)
  }
})

addressRouter.patch('/:id', async (req, res, next) => {
  try {
    const body = addressInput.partial().parse(req.body)
    const existing = await prisma.customerAddress.findUnique({
      where: { id: req.params.id },
    })

    if (!existing || existing.customerId !== req.user!.id) {
      throw new HttpError(404, 'Address not found')
    }

    const coordsProvided = body.latitude !== undefined || body.lat !== undefined || body.longitude !== undefined || body.lng !== undefined
    let latitude = existing.latitude
    let longitude = existing.longitude
    if (coordsProvided) {
      const next = resolveCoords({
        ...body,
        label: body.label ?? existing.label,
      } as z.infer<typeof addressInput>)
      if ((next.latitude == null) !== (next.longitude == null)) {
        throw new HttpError(400, 'Latitude and longitude must be updated together')
      }
      latitude = next.latitude
      longitude = next.longitude
    }

    if (coordsProvided && latitude != null && longitude != null && !isWithinPakistan(latitude, longitude)) {
      throw new HttpError(400, 'Map location must be within Pakistan')
    }

    const recipientName = body.recipientName !== undefined ? body.recipientName : existing.recipientName
    const houseNo = body.houseNo !== undefined ? body.houseNo : existing.houseNo
    const street = body.street !== undefined ? body.street : existing.street
    const subCity =
      body.area !== undefined ? body.area : body.subCity !== undefined ? body.subCity : existing.subCity
    let city = body.city !== undefined ? body.city : existing.city
    const state = body.state !== undefined ? body.state : existing.state
    let country = body.country !== undefined ? body.country : existing.country
    const postalCode = body.postalCode !== undefined ? body.postalCode : existing.postalCode
    const landmark = body.landmark !== undefined ? body.landmark : existing.landmark
    const phone = body.phone !== undefined ? body.phone : existing.phone
    const deliveryInstructions =
      body.deliveryInstructions !== undefined ? body.deliveryInstructions : existing.deliveryInstructions
    city = normalizeCityForPin(city, latitude, longitude)
    if (city === 'Karachi' && !String(country).trim()) country = 'Pakistan'

    const addressFieldsChanged =
      body.street !== undefined ||
      body.area !== undefined ||
      body.subCity !== undefined ||
      body.city !== undefined ||
      body.state !== undefined ||
      body.country !== undefined ||
      body.postalCode !== undefined ||
      body.houseNo !== undefined ||
      body.line !== undefined

    const finalLine =
      formatCustomerLine({
        houseNo,
        street,
        area: subCity,
        city,
        landmark,
        line: body.line !== undefined ? body.line : existing.line,
      }) || existing.line

    if (addressFieldsChanged && !coordsProvided) {
      latitude = null
      longitude = null
      const geocoded = await geocodeStructuredAddress({
        street: [houseNo, street].filter(Boolean).join(' '),
        subCity,
        city,
        state,
        postalCode,
        country,
        line: finalLine,
      })
      if (geocoded && isPakistanPlace(geocoded)) {
        latitude = geocoded.latitude
        longitude = geocoded.longitude
      }
    }

    const normalizedRegion = normalizePakistanRegion(String(state ?? ''))
    const normalizedPhone = normalizePakistanPhone(String(phone ?? ''))
    const countryText = String(country ?? '').trim()
    const normalizedCountry = countryText && isPakistanCountry(countryText) ? 'Pakistan' : country

    const eligibleForDefault = Boolean(
      normalizedCountry === 'Pakistan' &&
      normalizedRegion &&
      normalizedPhone &&
      latitude != null &&
      longitude != null &&
      isWithinPakistan(latitude, longitude)
    )

    if (body.isDefault === true && !eligibleForDefault) {
      throw new HttpError(400, 'Complete a valid Pakistani address before setting it as default')
    }

    const nextIsDefault = body.isDefault === true ||
      (body.isDefault === undefined && existing.isDefault && eligibleForDefault)

    const updated = await prisma.customerAddress.update({
      where: { id: existing.id },
      data: {
        label: body.label,
        line: finalLine,
        recipientName,
        houseNo,
        street,
        subCity,
        city,
        state: normalizedRegion ?? state,
        country: normalizedCountry,
        postalCode,
        landmark,
        phone: normalizedPhone ?? phone,
        deliveryInstructions,
        latitude,
        longitude,
        isDefault: nextIsDefault,
      },
    })

    if (updated.isDefault) {
      await prisma.customerAddress.updateMany({
        where: { customerId: req.user!.id, NOT: { id: updated.id } },
        data: { isDefault: false },
      })
    }

    res.json(mapAddress(updated))
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Check the address') : error)
  }
})

addressRouter.delete('/:id', async (req, res, next) => {
  try {
    const existing = await prisma.customerAddress.findUnique({
      where: { id: req.params.id },
    })

    if (!existing || existing.customerId !== req.user!.id) {
      throw new HttpError(404, 'Address not found')
    }

    await prisma.customerAddress.delete({ where: { id: existing.id } })

    if (existing.isDefault) {
      const remainingAddresses = await prisma.customerAddress.findMany({
        where: { customerId: req.user!.id },
        orderBy: { label: 'asc' },
      })

      const nextDefault = remainingAddresses.find((address) => Boolean(
        isPakistanCountry(String(address.country ?? '')) &&
        normalizePakistanRegion(String(address.state ?? '')) &&
        normalizePakistanPhone(String(address.phone ?? '')) &&
        address.latitude != null &&
        address.longitude != null &&
        isWithinPakistan(address.latitude, address.longitude)
      ))
      if (nextDefault) {
        await prisma.customerAddress.update({
          where: { id: nextDefault.id },
          data: { isDefault: true },
        })
      }
    }

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})


