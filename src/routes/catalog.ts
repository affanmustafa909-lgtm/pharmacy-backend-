
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { Router } from 'express'
import multer from 'multer'
import { z } from 'zod'
import { isExpired } from '../lib/expiry.js'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { optionalAuth, requireAuth, requireRole } from '../middleware/auth.js'
import { isSellable, mapCatalogProduct } from '../services/catalogMap.js'
import { DEFAULT_MAX_DELIVERY_DISTANCE_KM, resolveStoreCity } from '../domain/deliveryArea.js'
import {
  isCustomerListableStore,
  parseDeliveryCities,
} from '../domain/pakistanLocation.js'
import { filterStoresAvailableToCustomer } from '../services/availableStores.js'
import { getStoreOrderEligibility } from '../domain/storeAvailability.js'
import { money } from '../services/money.js'
import { notifyScanSafetyAlert } from '../services/notifications.js'
import { normalizeMobileConfig } from '../services/mobileConfig.js'
import { sellableStock } from '../services/inventory.js'
import { findMedicineAlternatives } from '../services/medicineAlternatives.js'
import { lookupProductByCode } from '../services/masterData.js'
import { recognizeImageText } from '../services/scanOcr.js'
import { scanAnalyzeRateLimit } from '../services/scanRateLimit.js'
import { resolveBarcodeScan, resolveOcrIdentifyScan } from '../services/scanOrchestrator.js'
import { resolveVisionProvider, visionCapabilityStatus } from '../services/visionProvider.js'
import { getOfflineMedicineIndex } from '../services/offlineCatalog.js'

export const catalogRouter = Router()

function routeParam(value: string | string[] | undefined, name: string) {
  const id = Array.isArray(value) ? value[0] : value
  if (!id) throw new HttpError(400, `Missing ${name}`)
  return id
}

const scanImageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new HttpError(400, 'Upload an image of the prescription or medicine label'))
    }
    return cb(null, true)
  },
})
catalogRouter.get('/mobile-config', async (_req, res, next) => {
  try {
    const setting = await prisma.setting.findUnique({
      where: { id: 'default' },
    })

    const promos = await prisma.promoCode.findMany({
      where: { active: true },
      orderBy: { code: 'asc' },
    })

    res.json({
      config: normalizeMobileConfig(setting?.mobileConfig, setting?.currency),
      promos: promos.map((promo) => ({
        code: promo.code,
        label: promo.label,
        discount: money(promo.discount),
      })),
    })
  } catch (error) {
    next(error)
  }
})

catalogRouter.get('/promos/validate', async (req, res, next) => {
  try {
    const code = String(req.query.code ?? '').trim().toUpperCase()

    if (!code) {
      return res.status(400).json({ message: 'Enter a promo code' })
    }

    const promo = await prisma.promoCode.findFirst({
      where: { code, active: true },
    })

    if (!promo) {
      return res.status(404).json({ message: 'Promo code not found' })
    }

    res.json({
      code: promo.code,
      label: promo.label,
      discount: money(promo.discount),
    })
  } catch (error) {
    next(error)
  }
})

function mapStoreCatalogPayload(
  store: {
    id: string
    code: string
    name: string
    address: string
    country: string | null
    deliveryCities?: unknown
    maxDeliveryDistanceKm: number | null
    openUntil: string
    rating: number
    phone: string
    pharmacist: string
    mapLat: number | null
    mapLng: number | null
    status: string
    isOpen: boolean
    acceptingOrders: boolean
    weeklyHours: unknown
    closedDays: unknown
    holidayHours: unknown
    chargeRules: Array<{
      id: string
      label: string
      mode: string
      amount: unknown
      deliveryType: string | null
      minDistanceKm: number | null
      maxDistanceKm: number | null
      perKmRate: unknown
    }>
  },
  extras?: { deliveryDistanceKm?: number | null; available?: boolean },
) {
  const eligibility = getStoreOrderEligibility(store)
  return {
    id: store.id,
    code: store.code,
    name: store.name,
    address: store.address,
    city: resolveStoreCity(store),
    country: store.country || '',
    deliveryCities: parseDeliveryCities(store.deliveryCities),
    maxDeliveryDistanceKm: store.maxDeliveryDistanceKm ?? DEFAULT_MAX_DELIVERY_DISTANCE_KM,
    openUntil: store.openUntil,
    rating: store.rating,
    phone: store.phone,
    pharmacist: store.pharmacist,
    mapLat: store.mapLat,
    mapLng: store.mapLng,
    status: store.status,
    isOpen: store.isOpen,
    acceptingOrders: store.acceptingOrders,
    deliveryDistanceKm: extras?.deliveryDistanceKm ?? null,
    available: extras?.available ?? true,
    orderEligible: eligibility.eligible,
    orderEligibilityReason: eligibility.reason,
    weeklyHours: store.weeklyHours ?? {},
    closedDays: Array.isArray(store.closedDays) ? store.closedDays : [],
    holidayHours: Array.isArray(store.holidayHours) ? store.holidayHours : [],
    deliveryRules: store.chargeRules.map((rule) => ({
      id: rule.id,
      label: rule.label,
      mode: rule.mode,
      amount: money(rule.amount as never),
      deliveryType: rule.deliveryType,
      minDistanceKm: rule.minDistanceKm,
      maxDistanceKm: rule.maxDistanceKm,
      perKmRate: rule.perKmRate != null ? money(rule.perKmRate as never) : null,
    })),
  }
}

async function loadStoreForCatalog(storeId: string) {
  const store = await prisma.store.findUnique({
    where: { id: storeId },
    include: {
      chargeRules: {
        where: { kind: 'DELIVERY', active: true },
        orderBy: [{ deliveryType: 'asc' }, { minDistanceKm: 'asc' }, { amount: 'asc' }],
      },
    },
  })
  if (!store) throw new HttpError(404, 'Store not found')
  return store
}

/** Closed / paused / inactive stores must not be shoppable through catalog APIs. */
async function requireShopableCatalogStore(storeId: string) {
  const store = await loadStoreForCatalog(storeId)
  const eligibility = getStoreOrderEligibility(store)
  return { store, eligibility }
}
catalogRouter.get('/stores', optionalAuth, async (req, res, next) => {
  try {
    const addressId = String(req.query.addressId ?? '').trim() || undefined
    const latitudeRaw = String(req.query.lat ?? '').trim()
    const longitudeRaw = String(req.query.lng ?? '').trim()
    const latitude = latitudeRaw ? Number(latitudeRaw) : null
    const longitude = longitudeRaw ? Number(longitudeRaw) : null
    const city = String(req.query.city ?? '').trim() || undefined
    const country = String(req.query.country ?? '').trim() || undefined
    const q = String(req.query.q ?? '').trim().toLowerCase()
    const sort = String(req.query.sort ?? 'auto').trim().toLowerCase()
    const openOnly = String(req.query.openOnly ?? '').trim() === '1'
      || String(req.query.openOnly ?? '').trim().toLowerCase() === 'true'

    const storesRaw = await prisma.store.findMany({
      where: req.user?.role === 'CUSTOMER'
        ? { status: { in: ['draft', 'active', 'paused'] } }
        : { status: 'active', isOpen: true, acceptingOrders: true },
      include: {
        chargeRules: {
          where: { kind: 'DELIVERY', active: true },
          orderBy: [{ deliveryType: 'asc' }, { minDistanceKm: 'asc' }, { amount: 'asc' }],
        },
      },
      orderBy: { name: 'asc' },
    })

// Staff/admin browse all. Customer and guest listings exclude foreign demo locations.
    const isStaff = Boolean(req.user && req.user.role !== 'CUSTOMER')
    let stores = isStaff
      ? storesRaw
      : storesRaw.filter((store) => isCustomerListableStore(store))

    if (q) {
      stores = stores.filter((store) => {
        const cities = parseDeliveryCities(store.deliveryCities).join(' ')
        return [store.name, store.address, store.city, store.pharmacist, store.phone, store.code, cities]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(q))
      })
    }

    const visible = isStaff
      ? stores.map((store) => ({ ...store, deliveryDistanceKm: null as number | null, available: true }))
      : await filterStoresAvailableToCustomer(stores, {
          customerId: req.user?.id,
          addressId,
          latitude: Number.isFinite(latitude) ? latitude : null,
          longitude: Number.isFinite(longitude) ? longitude : null,
          city: city ?? null,
          country: country ?? null,
        })

    let payload = visible.map((store) => {
      const source = stores.find((candidate) => candidate.id === store.id)!
      return mapStoreCatalogPayload(source, {
        deliveryDistanceKm: store.deliveryDistanceKm,
        available: store.available,
      })
    })

    if (openOnly) {
      payload = payload.filter((store) => store.orderEligible)
    }

    payload.sort((a, b) => {
      if (sort === 'name') return a.name.localeCompare(b.name)
      if (sort === 'rating') return b.rating - a.rating
      if (sort === 'distance') {
        const aDist = a.deliveryDistanceKm
        const bDist = b.deliveryDistanceKm
        if (aDist != null && bDist != null && aDist !== bDist) return aDist - bDist
        if (aDist != null && bDist == null) return -1
        if (aDist == null && bDist != null) return 1
        return a.name.localeCompare(b.name)
      }
      // auto: eligible → available → distance → name
      const aEligible = a.orderEligible ? 0 : 1
      const bEligible = b.orderEligible ? 0 : 1
      if (aEligible !== bEligible) return aEligible - bEligible
      const aAvail = a.available === false ? 1 : 0
      const bAvail = b.available === false ? 1 : 0
      if (aAvail !== bAvail) return aAvail - bAvail
      const aDist = a.deliveryDistanceKm
      const bDist = b.deliveryDistanceKm
      if (aDist != null && bDist != null && aDist !== bDist) return aDist - bDist
      if (aDist != null && bDist == null) return -1
      if (aDist == null && bDist != null) return 1
      return a.name.localeCompare(b.name)
    })

    res.json({ stores: payload })
  } catch (error) {
    next(error)
  }
})

catalogRouter.get('/stores/:id', optionalAuth, async (req, res, next) => {
  try {
    const id = routeParam(req.params.id, 'store id')
    const store = await loadStoreForCatalog(id)
    const isStaff = Boolean(req.user && req.user.role !== 'CUSTOMER')
    if (!isStaff && !isCustomerListableStore(store)) {
      throw new HttpError(404, 'Store not found')
    }

    const addressId = String(req.query.addressId ?? '').trim() || undefined
    const latitudeRaw = String(req.query.lat ?? '').trim()
    const longitudeRaw = String(req.query.lng ?? '').trim()
    const latitude = latitudeRaw ? Number(latitudeRaw) : null
    const longitude = longitudeRaw ? Number(longitudeRaw) : null
    const city = String(req.query.city ?? '').trim() || undefined
    const country = String(req.query.country ?? '').trim() || undefined

    let deliveryDistanceKm: number | null = null
    let available = true
    if (!isStaff) {
      const [matched] = await filterStoresAvailableToCustomer([store], {
        customerId: req.user?.id,
        addressId,
        latitude: Number.isFinite(latitude) ? latitude : null,
        longitude: Number.isFinite(longitude) ? longitude : null,
        city: city ?? null,
        country: country ?? null,
      })
      deliveryDistanceKm = matched?.deliveryDistanceKm ?? null
      available = matched?.available ?? false
    }

    res.json({
      store: mapStoreCatalogPayload(store, {
        deliveryDistanceKm,
        available,
      }),
    })
  } catch (error) {
    next(error)
  }
})

catalogRouter.get('/companies', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()
    const brands = await prisma.product.findMany({
      where: {
        held: false,
        onlineSale: true,
        published: true,
        ...(storeId ? { storeId } : {}),
      },
      select: { brand: true },
      distinct: ['brand'],
      orderBy: { brand: 'asc' },
    })

    const items = brands
      .map((row) => row.brand.trim())
      .filter(Boolean)
      .map((name) => ({ id: name, name }))

    res.json({ items, companies: items.map((item) => item.name) })
  } catch (error) {
    next(error)
  }
})

catalogRouter.get('/lookup', async (req, res, next) => {
  try {
    const code = String(req.query.code ?? '').trim()
    const storeId = String(req.query.storeId ?? '').trim()
    if (!code) throw new HttpError(400, 'Enter a product code')

    const product = await prisma.product.findFirst({
      where: {
        held: false,
        onlineSale: true,
        published: true,
        ...(storeId ? { storeId } : {}),
        OR: [
          { id: code },
          { sku: { equals: code, mode: 'insensitive' } },
          { batch: { equals: code, mode: 'insensitive' } },
          { name: { equals: code, mode: 'insensitive' } },
        ],
      },
      include: { store: true },
    })

    if (!product) throw new HttpError(404, 'No product matched that code')

    const availableStock = await sellableStock(product.id)
    const mappedProduct = mapCatalogProduct({
      ...product,
      stock: availableStock,
    })

    res.json({
      product: {
        ...mappedProduct,
        stock: availableStock,
        inStock: availableStock > 0,
        outOfStock: availableStock <= 0,
      },
    })
  } catch (error) {
    next(error)
  }
})

catalogRouter.get('/categories', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()
    const master = await prisma.category.findMany({ orderBy: { name: 'asc' } })

    if (storeId) {
      const { eligibility } = await requireShopableCatalogStore(storeId)
      if (!eligibility.eligible) {
        return res.json({
          categories: [],
          orderEligible: false,
          orderEligibilityReason: eligibility.reason,
        })
      }
    }

    const products = await prisma.product.findMany({
      where: {
        held: false,
        onlineSale: true,
        published: true,
        ...(storeId ? { storeId } : {}),
      },
      select: {
        id: true,
        category: true,
        expiry: true,
      },
      orderBy: { category: 'asc' },
    })

    const categories = new Set<string>(master.map((row) => row.name))

    for (const product of products) {
      if (!product.category.trim()) continue

      const stock = await sellableStock(product.id)

      if (stock > 0 || !isExpired(product.expiry)) {
        categories.add(product.category)
      }
    }

    res.json({
      categories: [...categories].sort((a, b) => a.localeCompare(b)),
      items: master,
      orderEligible: true,
      orderEligibilityReason: null,
    })
  } catch (error) {
    next(error)
  }
})

catalogRouter.get('/companies', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()
    const master = await prisma.company.findMany({ orderBy: { name: 'asc' } })
    if (master.length) {
      return res.json({ companies: master.map((row) => row.name), items: master })
    }
    const brands = await prisma.product.findMany({
      where: {
        held: false,
        onlineSale: true,
        published: true,
        brand: { not: '' },
        ...(storeId ? { storeId } : {}),
      },
      select: { brand: true },
      distinct: ['brand'],
      orderBy: { brand: 'asc' },
    })
    const names = brands.map((row) => row.brand).filter(Boolean)
    res.json({
      companies: names,
      items: names.map((name) => ({ id: name, name, code: '' })),
    })
  } catch (error) {
    next(error)
  }
})

/** Resolve a product by barcode, QR payload, or SKU. Public catalog lookup preserved. */
catalogRouter.get('/lookup', optionalAuth, async (req, res, next) => {
  try {
    const code = String(req.query.code ?? '').trim()
    const storeId = String(req.query.storeId ?? '').trim() || undefined
    if (!code) throw new HttpError(400, 'Enter a barcode, QR payload, or SKU')

    // Authenticated customers get match classification + history via orchestrator.
    if (req.user?.role === 'CUSTOMER') {
      const resolved = await resolveBarcodeScan({
        code,
        storeId,
        customerId: req.user.id,
      })
      await notifyScanSafetyAlert({
        customerId: req.user.id,
        safety: 'safety' in resolved ? resolved.safety : undefined,
        scanKey: `barcode:${code}`,
      })
      if (resolved.matchStatus === 'exact' && resolved.exactMatch) {
        return res.json({
          product: resolved.exactMatch,
          matchStatus: resolved.matchStatus,
          matchLabel: resolved.matchLabel,
          availability: resolved.availability,
          pendingMedicine: resolved.pendingMedicine,
        })
      }
      if (resolved.pendingMedicine) {
        return res.status(404).json({
          message: resolved.matchLabel,
          matchStatus: resolved.matchStatus,
          pendingMedicine: resolved.pendingMedicine,
        })
      }
      throw new HttpError(404, resolved.matchLabel || 'No medicine matched this barcode, QR code, or SKU')
    }

    const product = await lookupProductByCode({ code, storeId })
    if (!product) {
      throw new HttpError(404, 'No medicine matched this barcode, QR code, or SKU')
    }
    const availableStock = await sellableStock(product.id)
    res.json({
      product: {
        ...mapCatalogProduct({ ...product, stock: availableStock }),
        stock: availableStock,
        inStock: product.published && availableStock > 0 && !isExpired(product.expiry),
      },
      matchStatus: 'exact',
      matchLabel: 'Exact match (barcode)',
    })
  } catch (error) {
    next(error)
  }
})

/** Offline barcode identity index (no live stock/price as current). */
catalogRouter.get('/offline-index', optionalAuth, async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId || '').trim() || undefined
    const limit = Number(req.query.limit || 2000)
    res.setHeader('Cache-Control', 'private, max-age=300')
    res.json(
      await getOfflineMedicineIndex({
        storeId,
        limit: Number.isFinite(limit) ? limit : 2000,
      }),
    )
  } catch (error) {
    next(error)
  }
})

/** Authenticated barcode scan with history + pending intake foundations. */
catalogRouter.post('/scan/barcode', optionalAuth, scanAnalyzeRateLimit({ max: 60 }), async (req, res, next) => {
  try {
    const body = z
      .object({
        code: z.string().trim().min(1).max(128),
        storeId: z.string().trim().min(1).optional(),
      })
      .parse(req.body)
    const customerId = req.user?.role === 'CUSTOMER' ? req.user.id : undefined
    const resolved = await resolveBarcodeScan({
      code: body.code,
      storeId: body.storeId,
      customerId,
    })
    await notifyScanSafetyAlert({
      customerId,
      safety: 'safety' in resolved ? resolved.safety : undefined,
      scanKey: `barcode:${body.code}`,
    })
    res.json(resolved)
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, error.issues[0]?.message || 'Check barcode')
        : error,
    )
  }
})

catalogRouter.get('/strengths', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()

    if (storeId) {
      const { eligibility } = await requireShopableCatalogStore(storeId)
      if (!eligibility.eligible) {
        return res.json({
          strengths: [],
          orderEligible: false,
          orderEligibilityReason: eligibility.reason,
        })
      }
    }

    const rows = await prisma.product.findMany({
      where: {
        held: false,
        onlineSale: true,
        published: true,
        strength: { not: '' },
        ...(storeId ? { storeId } : {}),
      },
      select: { strength: true },
      distinct: ['strength'],
      orderBy: { strength: 'asc' },
    })

    res.json({
      strengths: rows.map((row) => row.strength).filter(Boolean),
      orderEligible: true,
      orderEligibilityReason: null,
    })
  } catch (error) {
    next(error)
  }
})

catalogRouter.get('/suggest', async (req, res, next) => {
  try {
    const q = String(req.query.q ?? '').trim()

    if (q.length < 1) {
      return res.json({ suggestions: [] })
    }

    const products = await prisma.product.findMany({
      where: {
        held: false,
        onlineSale: true,
        published: true,
        OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { brand: { contains: q, mode: 'insensitive' } },
          { genericName: { contains: q, mode: 'insensitive' } },
          { strength: { contains: q, mode: 'insensitive' } },
        ],
      },
      select: {
        name: true,
        brand: true,
        genericName: true,
      },
      orderBy: { name: 'asc' },
      take: 100,
    })

    const seen = new Set<string>()
    const suggestions: { type: string; label: string; q: string }[] = []

    for (const product of products) {
      for (const [type, label] of [
        ['name', product.name],
        ['brand', product.brand],
        ['generic', product.genericName],
      ] as const) {
        const value = label.trim()

        if (!value) continue
        if (!value.toLowerCase().includes(q.toLowerCase())) continue

        const key = `${type}:${value.toLowerCase()}`

        if (seen.has(key)) continue

        seen.add(key)
        suggestions.push({ type, label: value, q: value })

        if (suggestions.length >= 8) break
      }

      if (suggestions.length >= 8) break
    }

    res.json({ suggestions })
  } catch (error) {
    next(error)
  }
})

catalogRouter.get('/products', async (req, res, next) => {
  try {
    const q = String(req.query.q ?? '').trim()
    const storeId = String(req.query.storeId ?? '').trim()
    const category = String(req.query.category ?? '').trim()
    const brand = String(req.query.brand ?? req.query.company ?? '').trim()
    const companyId = String(req.query.companyId ?? '').trim()
    const strength = String(req.query.strength ?? '').trim()
    const inStockRaw = String(req.query.inStock ?? '').trim().toLowerCase()

    if (storeId) {
      const { eligibility } = await requireShopableCatalogStore(storeId)
      if (!eligibility.eligible) {
        return res.json({
          products: [],
          orderEligible: false,
          orderEligibilityReason: eligibility.reason,
        })
      }
    }

    const setting = await prisma.setting.findUnique({
      where: { id: 'default' },
    })

    const showOutOfStock = setting?.showOutOfStock ?? true

    const products = await prisma.product.findMany({
      where: {
        held: false,
        onlineSale: true,
        published: true,
        ...(storeId ? { storeId } : {}),
        ...(category ? { category: { equals: category, mode: 'insensitive' } } : {}),
        ...(brand ? { brand: { equals: brand, mode: 'insensitive' } } : {}),
        ...(companyId ? { companyId } : {}),
        ...(strength
          ? { strength: { equals: strength, mode: 'insensitive' } }
          : {}),
        ...(q
          ? {
              OR: [
                { name: { contains: q, mode: 'insensitive' } },
                { brand: { contains: q, mode: 'insensitive' } },
                { genericName: { contains: q, mode: 'insensitive' } },
                { strength: { contains: q, mode: 'insensitive' } },
                { category: { contains: q, mode: 'insensitive' } },
                { sku: { contains: q, mode: 'insensitive' } },
                { barcode: { contains: q, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      include: { store: true, company: true, categoryRef: true },
      orderBy: { name: 'asc' },
    })

    const mapped = await Promise.all(
      products.map(async (product) => {
        // Cross-store / unscoped listings must also hide products from ineligible
        // or foreign-demo stores (customer-facing Pakistan catalog only).
        if (!storeId && product.store) {
          if (!isCustomerListableStore(product.store)) return null
          const eligibility = getStoreOrderEligibility(product.store)
          if (!eligibility.eligible) return null
        }

        const availableStock = await sellableStock(product.id)

        const mappedProduct = mapCatalogProduct({
          ...product,
          stock: availableStock,
        })

        return {
          ...mappedProduct,
          stock: availableStock,
          inStock: availableStock > 0,
          outOfStock: availableStock <= 0,
        }
      }),
    )

    const filtered = mapped.filter((product): product is NonNullable<typeof product> => {
      if (!product) return false
      if (inStockRaw === 'true') return product.inStock
      if (inStockRaw === 'false') return !product.inStock
      if (!showOutOfStock) return product.inStock
      return true
    })

    res.json({
      products: filtered,
      orderEligible: true,
      orderEligibilityReason: null,
    })
  } catch (error) {
    next(error)
  }
})

catalogRouter.get('/products/:id', async (req, res, next) => {
  try {
    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
      include: { store: true },
    })

    if (
      !product ||
      product.held ||
      !product.onlineSale ||
      !product.published
    ) {
      throw new HttpError(404, 'Product not found')
    }

    const storeEligibility = product.store
      ? getStoreOrderEligibility(product.store)
      : { eligible: false, reason: 'Store unavailable' }

    // Individual product pages remain readable for transparency, but ineligible
    // stores are flagged so clients can block add-to-cart / shopping actions.
    const availableStock = await sellableStock(product.id)

    const mappedProduct = mapCatalogProduct({
      ...product,
      stock: availableStock,
    })

    res.json({
      product: {
        ...mappedProduct,
        stock: availableStock,
        inStock: availableStock > 0 && storeEligibility.eligible,
        outOfStock: availableStock <= 0 || !storeEligibility.eligible,
        orderEligible: storeEligibility.eligible,
        orderEligibilityReason: storeEligibility.reason,
      },
    })
  } catch (error) {
    next(error)
  }
})

/** Same-formula / active-ingredient alternatives for a catalog product. */
catalogRouter.get('/products/:id/alternatives', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim() || undefined
    const preferExact = String(req.query.exact ?? '') === '1'
    const result = await findMedicineAlternatives({
      productId: routeParam(req.params.id, 'product id'),
      storeId,
      preferExact,
    })
    res.json(result)
  } catch (error) {
    next(error)
  }
})

/**
 * Identify a medicine from scan text / name query and return same-formula alternatives.
 * Used by mobile Scan and the customer / desk portals.
 */
catalogRouter.post(
  '/scan/identify',
  optionalAuth,
  scanAnalyzeRateLimit({ max: 40 }),
  async (req, res, next) => {
    try {
      const body = z
        .object({
          productId: z.string().trim().min(1).optional(),
          query: z.string().trim().max(200).optional(),
          scannedText: z.string().trim().max(4000).optional(),
          storeId: z.string().trim().min(1).optional(),
          preferExact: z.boolean().optional(),
        })
        .parse(req.body)

      if (!body.productId && !body.query && !body.scannedText) {
        throw new HttpError(400, 'Provide scanned text, a medicine name, or a product id')
      }

      // Preserve productId path via existing alternatives helper.
      if (body.productId) {
        const result = await findMedicineAlternatives({
          productId: body.productId,
          query: body.query,
          scannedText: body.scannedText,
          storeId: body.storeId,
          preferExact: body.preferExact,
        })
        return res.json({ ...result, ...visionCapabilityStatus(), matchStatus: result.identified ? 'exact' : 'unidentified' })
      }

      const resolved = await resolveOcrIdentifyScan({
        method: 'manual',
        scannedText: body.scannedText,
        query: body.query,
        storeId: body.storeId,
        customerId: req.user?.role === 'CUSTOMER' ? req.user.id : undefined,
      })
      await notifyScanSafetyAlert({
        customerId: req.user?.role === 'CUSTOMER' ? req.user.id : undefined,
        safety: resolved.safety,
        scanKey: `identify:${body.productId || body.query || body.scannedText || 'scan'}`.slice(0, 80),
      })
      res.json(resolved)
    } catch (error) {
      next(
        error instanceof z.ZodError
          ? new HttpError(400, error.issues[0]?.message || 'Check scan identify details')
          : error,
      )
    }
  },
)

/** OCR a captured prescription / label image. Returns extracted text only — never invents medicine names. */
catalogRouter.post('/scan/ocr', optionalAuth, scanAnalyzeRateLimit(), (req, res, next) => {
  scanImageUpload.single('image')(req, res, async (uploadError) => {
    try {
      if (uploadError) throw uploadError
      if (!req.file?.buffer?.length) {
        throw new HttpError(400, 'Capture or upload an image to extract medicine text')
      }
      const ocr = await recognizeImageText({ buffer: req.file.buffer })
      if (!ocr.text) {
        throw new HttpError(
          422,
          'No readable text was found in this image. Try again with clearer focus and lighting.',
        )
      }
      const { extractMedicineFieldsFromOcr } = await import('../services/scanFields.js')
      res.json({
        text: ocr.text,
        medicineHint: ocr.medicineHint,
        confidence: ocr.confidence,
        extractedFields: extractMedicineFieldsFromOcr(ocr.text),
        ...visionCapabilityStatus(),
      })
    } catch (error) {
      next(error)
    }
  })
})

/**
 * OCR an image, then identify same-formula alternatives from the extracted text.
 * Used by mobile camera/gallery scan so placeholder OCR is never required.
 */
catalogRouter.post('/scan/analyze', optionalAuth, scanAnalyzeRateLimit(), (req, res, next) => {
  scanImageUpload.single('image')(req, res, async (uploadError) => {
    try {
      if (uploadError) throw uploadError
      if (!req.file?.buffer?.length) {
        throw new HttpError(400, 'Capture or upload an image to scan')
      }
      const storeId = String(req.body?.storeId ?? '').trim() || undefined
      const visionProvider = resolveVisionProvider()
      const [ocr, visionResult] = await Promise.all([
        recognizeImageText({ buffer: req.file.buffer }),
        visionProvider
          ? visionProvider
              .recognizeLabel({ imageBuffer: req.file.buffer, mimeType: req.file.mimetype })
              .catch(() => null)
          : Promise.resolve(null),
      ])
      const combinedText = [ocr.text, visionResult?.ok ? visionResult.text : '']
        .filter(Boolean)
        .join('\n')
        .trim()
      const combinedHint =
        (visionResult?.ok ? visionResult.fields?.name || visionResult.fields?.genericName : '') ||
        ocr.medicineHint ||
        undefined
      const isLowConfidenceVision = Boolean(visionResult?.ok && visionResult.confidenceLevel === 'low')

      if (!combinedText && !combinedHint && !isLowConfidenceVision) {
        throw new HttpError(
          422,
          visionResult && !visionResult.ok && visionResult.errorMessage
            ? `No readable text was found in this image. (${visionResult.errorMessage})`
            : 'No readable text was found in this image. Try again with clearer focus and lighting.',
        )
      }
      const resolved = await resolveOcrIdentifyScan({
        method: visionResult?.ok ? 'vision' : 'ocr',
        scannedText: combinedText,
        query: combinedHint,
        barcode: visionResult?.ok ? visionResult.barcode : null,
        storeId,
        customerId: req.user?.role === 'CUSTOMER' ? req.user.id : undefined,
        imageBuffer: req.file.buffer,
        aiResult: visionResult,
      })
      await notifyScanSafetyAlert({
        customerId: req.user?.role === 'CUSTOMER' ? req.user.id : undefined,
        safety: resolved.safety,
        scanKey: `image:${resolved.pendingMedicine?.id || resolved.exactMatch?.id || 'scan'}`,
      })
      if (resolved.pendingMedicine?.id) {
        const ext = req.file.mimetype === 'image/png' ? 'png' : 'jpg'
        const filename = `${resolved.pendingMedicine.id}-${randomUUID().slice(0, 8)}.${ext}`
        const dir = path.resolve(process.cwd(), 'uploads', 'scan-pending')
        await fs.mkdir(dir, { recursive: true })
        await fs.writeFile(path.join(dir, filename), req.file.buffer)
        await prisma.pendingMedicine.updateMany({
          where: { id: resolved.pendingMedicine.id, imageUrl: '' },
          data: { imageUrl: filename },
        })
      }
      res.json({
        ocr: {
          text: ocr.text,
          medicineHint: ocr.medicineHint,
          confidence: ocr.confidence,
        },
        ...resolved,
      })
    } catch (error) {
      next(error)
    }
  })
})
catalogRouter.get('/products/:id/availability', async (req, res, next) => {
  try {
    const product = await prisma.product.findUnique({
      where: { id: req.params.id },
    })

    if (!product) {
      throw new HttpError(404, 'Product not found')
    }

    const rows = await prisma.product.findMany({
      where: {
        sku: product.sku,
        held: false,
        onlineSale: true,
        published: true,
        store: {
          isOpen: true,
          status: 'active',
          acceptingOrders: true,
        },
      },
      include: { store: true },
      orderBy: { price: 'asc' },
    })

    const stores = (
      await Promise.all(
        rows.map(async (row) => {
          if (!isCustomerListableStore(row.store)) return null
          const eligibility = getStoreOrderEligibility(row.store)
          if (!eligibility.eligible) return null
          const stock = await sellableStock(row.id)

          return {
            productId: row.id,
            storeId: row.storeId,
            storeName: row.store.name,
            address: row.store.address,
            openUntil: row.store.openUntil,
            price: money(row.price),
            stock,
            inStock: stock > 0,
            expired: stock <= 0 && isExpired(row.expiry),
            expiry: row.expiry,
            batch: row.batch,
            orderEligible: true as const,
            orderEligibilityReason: null as string | null,
          }
        }),
      )
    ).filter((row): row is NonNullable<typeof row> => row != null)

    res.json({
      sku: product.sku,
      stores,
    })
  } catch (error) {
    next(error)
  }
})

catalogRouter.post(
  '/products/:id/notify',
  requireAuth,
  requireRole('CUSTOMER', 'ADMIN', 'STAFF'),
  async (req, res, next) => {

  try {
    const productId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id

    if (!productId) {
      throw new HttpError(400, 'Product ID is required')
    }
    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { store: true },
    })

    if (!product) {
      throw new HttpError(404, 'Product not found')
    }

    if (product.held || !product.onlineSale || !product.published) {
      throw new HttpError(400, 'This product is not available for online sale')
    }

    if (isSellable(product)) {
      const stock = await sellableStock(product.id)

      if (stock > 0) {
        throw new HttpError(400, 'This product is already in stock')
      }
    }

    const alert = await prisma.stockAlert.upsert({
      where: {
        customerId_storeId_sku: {
          customerId: req.user!.id,
          storeId: product.storeId,
          sku: product.sku,
        },
      },
      create: {
        customerId: req.user!.id,
        storeId: product.storeId,
        productId: product.id,
        sku: product.sku,
        productName: product.name,
        active: true,
      },
      update: {
        productId: product.id,
        productName: product.name,
        active: true,
      },
    })

    res.status(201).json({
      id: alert.id,
      sku: alert.sku,
      storeId: alert.storeId,
      productName: alert.productName,
      active: alert.active,
    })
  } catch (error) {
    next(error)
  }
},
)

catalogRouter.delete(
  '/products/:id/notify',
  requireAuth,
  requireRole('CUSTOMER', 'ADMIN', 'STAFF'),
  async (req, res, next) => {
  try {
    const productId = Array.isArray(req.params.id)
      ? req.params.id[0]
      : req.params.id

    if (!productId) {
      throw new HttpError(400, 'Product ID is required')
    }
    const product = await prisma.product.findUnique({
      where: { id: productId },
    })

    if (!product) {
      throw new HttpError(404, 'Product not found')
    }

    await prisma.stockAlert.updateMany({
      where: {
        customerId: req.user!.id,
        storeId: product.storeId,
        sku: product.sku,
        active: true,
      },
      data: { active: false },
    })

    res.json({ ok: true })
  } catch (error) {
    next(error)
  }
},
)
