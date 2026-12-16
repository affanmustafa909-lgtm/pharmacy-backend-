import type { ChargeRule } from '@prisma/client'
import { calculateCharges, type ChargeRuleInput } from '../domain/charges.js'
import { getStoreOrderEligibility } from '../domain/storeAvailability.js'
import { prisma } from '../lib/prisma.js'
import { HttpError } from '../lib/http.js'
import { isWithinPakistan } from '../lib/pakistanBoundary.js'
import { isPakistanCountry, normalizePakistanPhone, normalizePakistanRegion } from '../lib/pakistanAddress.js'
import { formatAddressLine, geocodeStructuredAddress } from './geocode.js'
import { getDeliveryDistanceKm, haversineDistanceKm } from './distance.js'
import { DEFAULT_MAX_DELIVERY_DISTANCE_KM } from '../domain/deliveryArea.js'
import { formatAddressLine as formatCustomerLine, storeCoversArea } from './deliveryAddress.js'
import { money } from './money.js'
import { getDeliveryEtaMinutes } from '../domain/deliveryEta.js'

/** Ignore geocoder hits that land far from every pharmacy pin (e.g. "sdf" â†’ Iran). */
const GEOCODE_OUTLIER_KM = 80

function toRule(rule: ChargeRule): ChargeRuleInput {
  return {
    kind: rule.kind,
    label: rule.label,
    mode: rule.mode,
    amount: money(rule.amount),
    percentBase: rule.percentBase,
    deliveryType: rule.deliveryType,
    minDistanceKm: rule.minDistanceKm,
    maxDistanceKm: rule.maxDistanceKm,
    perKmRate: rule.perKmRate != null ? money(rule.perKmRate) : null,
    active: rule.active,
  }
}

export type NearbyAddress = {
  houseNo?: string
  street?: string
  area?: string
  city?: string
  state?: string
  country?: string
  phone?: string
  landmark?: string
  line?: string
  lat?: number | null
  lng?: number | null
}

export async function findNearbyStores(input: {
  address: NearbyAddress
  addressId?: string
  customerId?: string
  skus?: { sku: string; quantity: number }[]
  deliveryType?: 'standard' | 'express' | 'pickup'
}) {
  const deliveryType = input.deliveryType ?? 'standard'
  let address = { ...input.address }

  if (deliveryType !== 'pickup') {
    if (input.addressId) {
      if (!input.customerId) {
        throw new HttpError(400, 'Customer is required to use a saved delivery address')
      }

      const saved = await prisma.customerAddress.findFirst({
        where: { id: input.addressId, customerId: input.customerId },
      })

      if (!saved) {
        throw new HttpError(400, 'Selected delivery address was not found')
      }

      address = {
        houseNo: saved.houseNo,
        street: saved.street,
        area: saved.subCity,
        city: saved.city,
        state: saved.state,
        country: saved.country,
        phone: saved.phone,
        landmark: saved.landmark,
        line: saved.line,
        lat: saved.latitude,
        lng: saved.longitude,
      }
    }

    if (!address.country || !isPakistanCountry(address.country)) {
      throw new HttpError(400, 'Delivery addresses must be within Pakistan')
    }
    if (!address.state || !normalizePakistanRegion(address.state)) {
      throw new HttpError(400, 'Select a valid Pakistani province or region')
    }
    if (!address.phone || !normalizePakistanPhone(address.phone)) {
      throw new HttpError(400, 'Enter a valid Pakistani mobile number')
    }
    if ((address.lat == null) !== (address.lng == null)) {
      throw new HttpError(400, 'Provide both delivery map coordinates')
    }
    if (
      address.lat != null &&
      address.lng != null &&
      !isWithinPakistan(address.lat, address.lng)
    ) {
      throw new HttpError(400, 'Delivery map location must be within Pakistan')
    }
  } else if (input.addressId && input.customerId) {
    const saved = await prisma.customerAddress.findFirst({
      where: { id: input.addressId, customerId: input.customerId },
    })
    if (saved) {
      address = {
        ...address,
        houseNo: saved.houseNo || address.houseNo,
        street: saved.street || address.street,
        area: saved.subCity || address.area,
        city: saved.city || address.city,
        landmark: saved.landmark || address.landmark,
        line: saved.line || address.line,
        lat: saved.latitude ?? address.lat ?? null,
        lng: saved.longitude ?? address.lng ?? null,
      }
    }
  }

  const line =
    formatCustomerLine({
      houseNo: address.houseNo,
      street: address.street,
      area: address.area,
      city: address.city,
      landmark: address.landmark,
      line: address.line,
    }) ||
    formatAddressLine({
      street: address.street,
      subCity: address.area,
      city: address.city,
      fallback: address.line,
    }) ||
    String(address.line ?? '').trim()

  let lat = address.lat ?? null
  let lng = address.lng ?? null
  const hadPinnedCoords = lat != null && lng != null

  const stores = await prisma.store.findMany({
    where: { status: 'active', isOpen: true, acceptingOrders: true },
    include: {
      deliveryOptions: true,
      chargeRules: { where: { active: true } },
      products: input.skus?.length
        ? {
            where: {
              sku: { in: input.skus.map((item) => item.sku) },
              held: false,
              onlineSale: true,
              published: true,
            },
          }
        : false,
    },
    orderBy: { name: 'asc' },
  })

  if ((lat == null || lng == null) && line) {
    try {
      const geocoded = await Promise.race([
        geocodeStructuredAddress({
          street: [address.houseNo, address.street].filter(Boolean).join(' '),
          subCity: address.area,
          city: address.city,
          line,
          country: 'Pakistan',
        }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
      ])
      if (
        geocoded &&
        isPakistanCountry(geocoded.country) &&
        isWithinPakistan(geocoded.latitude, geocoded.longitude)
      ) {
        const nearestKm = stores
          .filter(
            (store) =>
              store.mapLat != null &&
              store.mapLng != null &&
              isWithinPakistan(store.mapLat, store.mapLng),
          )
          .map((store) =>
            haversineDistanceKm({
              fromLat: store.mapLat!,
              fromLng: store.mapLng!,
              toLat: geocoded.latitude,
              toLng: geocoded.longitude,
            }),
          )
          .sort((a, b) => a - b)[0]
        // Ignore ambiguous geocoder hits far from every Pakistani pharmacy pin.
        if (nearestKm == null || nearestKm <= GEOCODE_OUTLIER_KM) {
          lat = geocoded.latitude
          lng = geocoded.longitude
        }
      }
    } catch {
      // Geocoder outages must not break checkout coverage checks.
    }
  }

  if (deliveryType !== 'pickup') {
    if (lat == null || lng == null || !isWithinPakistan(lat, lng)) {
      throw new HttpError(400, 'Confirm a map pin within Pakistan for delivery')
    }
  }

  const skuQty = new Map((input.skus ?? []).map((item) => [item.sku, item.quantity]))
  const hasCustomerGeo = lat != null && lng != null

  // Prefer a human product name even when a store does not carry the SKU.
  const catalogNames = new Map<string, string>()
  if (input.skus?.length) {
    const named = await prisma.product.findMany({
      where: { sku: { in: input.skus.map((item) => item.sku) }, published: true },
      select: { sku: true, name: true },
      distinct: ['sku'],
    })
    for (const row of named) catalogNames.set(row.sku, row.name)
  }

  const isOpenEndedArea = (deliveryArea: string | null | undefined) => {
    const zone = String(deliveryArea ?? '').trim().toLowerCase()
    return !zone || zone === 'local delivery area' || zone === 'all'
  }

  const closedInRangeReasons = new Map<string, string>()

  let rows = (await Promise.all(stores.map(async (store) => {
      if (
        deliveryType !== 'pickup' &&
        store.mapLat != null &&
        store.mapLng != null &&
        !isWithinPakistan(store.mapLat, store.mapLng)
      ) {
        return null
      }
      let distanceKm: number | null = null
      const hasStoreGeo =
        store.mapLat != null &&
        store.mapLng != null &&
        isWithinPakistan(store.mapLat, store.mapLng)
      if (deliveryType !== 'pickup' && (!hasCustomerGeo || !hasStoreGeo)) {
        return null
      }

      if (deliveryType !== 'pickup' && hasCustomerGeo && hasStoreGeo) {
        distanceKm = await getDeliveryDistanceKm({
          fromLat: store.mapLat!,
          fromLng: store.mapLng!,
          toLat: lat!,
          toLng: lng!,
        })
      }

      const configuredMaxKm =
        store.maxDeliveryDistanceKm != null && store.maxDeliveryDistanceKm > 0
          ? store.maxDeliveryDistanceKm
          : DEFAULT_MAX_DELIVERY_DISTANCE_KM

      const maxKm = Math.min(configuredMaxKm, DEFAULT_MAX_DELIVERY_DISTANCE_KM)

      const geoCovers = distanceKm != null && distanceKm <= maxKm

      const explicitTextCovers = store.deliveryOptions.some(
        (option) =>
          option.available &&
          option.type !== 'pickup' &&
          !isOpenEndedArea(option.deliveryArea) &&
          storeCoversArea(option.deliveryArea, { ...address, line }),
      )

      // Admin-configured cities are explicit coverage, including cities beyond local radius.
      const configuredDeliveryCities = Array.isArray(store.deliveryCities)
        ? store.deliveryCities
            .filter((city): city is string => typeof city === 'string')
            .join(',')
        : ''
      const storeCitiesCover = storeCoversArea(configuredDeliveryCities, { ...address, line })

      // Only explicit nationwide settings count as open-ended coverage.
      const openEndedTextCovers = store.deliveryOptions.some(
        (option) =>
          option.available &&
          option.type !== 'pickup' &&
          ['all', 'nationwide', 'nationwide pakistan', 'pakistan'].includes(
            String(option.deliveryArea ?? '').trim().toLowerCase(),
          ),
      )

      let covers = false
      if (deliveryType === 'pickup') {
        covers = true
      } else if (hasCustomerGeo && hasStoreGeo) {
        covers = geoCovers || explicitTextCovers || storeCitiesCover
      } else if (hasCustomerGeo && !hasStoreGeo) {
        covers = explicitTextCovers || storeCitiesCover
      } else {
        covers = explicitTextCovers || storeCitiesCover || openEndedTextCovers
      }
      if (!covers) return null

      const eligibility = getStoreOrderEligibility(store)
      if (!eligibility.eligible) {
        closedInRangeReasons.set(store.id, eligibility.reason ?? 'Currently closed')
        return null
      }

      const option =
        store.deliveryOptions.length === 0
          ? null
          : store.deliveryOptions.find(
              (item) => item.type === deliveryType && item.available,
            ) ?? null

      if (store.deliveryOptions.length > 0 && !option) {
        return null
      }

      const charges = calculateCharges(
        0,
        deliveryType === 'pickup' ? 'pickup' : deliveryType,
        store.chargeRules.map(toRule),
        distanceKm,
      )

      const availability = (input.skus ?? []).map((wanted) => {
        const product = Array.isArray(store.products)
          ? store.products.find((row) => row.sku === wanted.sku)
          : undefined
        const qty = skuQty.get(wanted.sku) ?? wanted.quantity
        const inStock = Boolean(product && product.stock >= qty)
        return {
          sku: wanted.sku,
          quantity: qty,
          available: inStock,
          productId: product?.id ?? null,
          name: product?.name ?? catalogNames.get(wanted.sku) ?? wanted.sku,
          price: product ? money(product.price) : null,
          stock: product?.stock ?? 0,
        }
      })

      const canFulfillAll = !input.skus?.length || availability.every((item) => item.available)

      return {
        id: store.id,
        code: store.code,
        name: store.name,
        address: store.address,
        openUntil: store.openUntil,
        rating: store.rating,
        acceptingOrders: store.acceptingOrders,
        mapLat: store.mapLat,
        mapLng: store.mapLng,
        distanceKm,
        deliveryFee: charges.deliveryCharge,
        etaMinutes: getDeliveryEtaMinutes(deliveryType, distanceKm),
        deliveryArea: option?.deliveryArea ?? '',
        canFulfillAll,
        availability,
      }
    }))).filter((row): row is NonNullable<typeof row> => Boolean(row))
    .sort((a, b) => {
      if (a.canFulfillAll !== b.canFulfillAll) return a.canFulfillAll ? -1 : 1
      if (a.distanceKm == null && b.distanceKm == null) return a.name.localeCompare(b.name)
      if (a.distanceKm == null) return 1
      if (b.distanceKm == null) return -1
      return a.distanceKm - b.distanceKm
    })

  // If any nearby store can fill the cart, only list those â€” don't spam
  // "unavailable here" on every pharmacy that happens to be in range.
  const wantedSkus = input.skus?.length ?? 0
  const fulfillable = wantedSkus > 0 ? rows.filter((row) => row.canFulfillAll) : rows
  let message: string | null = null
  if (rows.length === 0) {
    if (closedInRangeReasons.size > 0) {
      const reason = [...closedInRangeReasons.values()][0]
      message = `${reason}. Nearby pharmacies are closed for delivery right now. Try store pickup or order later.`
    } else if (!hadPinnedCoords && !hasCustomerGeo) {
      message =
        'Confirm the map pin on your address. We could not match this location to a delivery area.'
    } else {
      message =
        'No pharmacy can deliver to this address right now. Change the address or choose store pickup.'
    }
  } else if (wantedSkus > 0 && fulfillable.length === 0) {
    message =
      'Nearby pharmacies are in range, but none have all cart items in stock. Change items or choose store pickup.'
  } else if (fulfillable.length > 0 && fulfillable.length < rows.length) {
    rows = fulfillable
    message = null
  } else {
    rows = fulfillable.length > 0 ? fulfillable : rows
  }

  return {
    address: { ...address, line, lat, lng },
    stores: rows,
    message,
  }
}
