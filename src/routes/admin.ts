
import { Router } from 'express'
import fs from 'node:fs'
import path from 'node:path'
import multer from 'multer'
import ExcelJS from 'exceljs'
import { z } from 'zod'
import type { ChargeKind, PercentBase, Prisma } from '@prisma/client'
import { assertChargeRule } from '../domain/charges.js'
import { isPakistanCoordinate } from '../domain/pakistanLocation.js'
import { isExpired, isValidExpiry, normalizeExpiry } from '../lib/expiry.js'
import { HttpError, pageParams } from '../lib/http.js'
import { resolveUploadPath, sendPrivateFile } from '../lib/privateUpload.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { dec, money } from '../services/money.js'
import { dec2, postCodReconcileJournal } from '../services/accounting.js'
import {
  getActiveCurrencyConfig,
  invalidateCurrencyCache,
  normalizeCurrencyCode,
  setActiveCurrencyCode,
} from '../services/currency.js'
import { normalizeMobileConfig } from '../services/mobileConfig.js'
import { listAdminCodSubmissions, reconcileCodSubmission } from '../services/codCash.js'
import { assertOtpReadyForDelivery } from '../services/deliveryOtp.js'
import {
  assertProofReadyForDelivery,
  countPodEvidence,
  resolveProofFile,
} from '../services/deliveryProof.js'
import {
  notifyCustomer,
  notifyCustomersWithOpenOrders,
  notifyRiderInbox,
  revokeActionableRiderOrderNotifications,
} from '../services/notifications.js'
import { assertStatusTransition } from '../services/orderStatus.js'
import {
  accessibleStoreIds,
  assertStoreAccess,
  assertSuperAdmin,
  canManageOrders,
  canReviewPrescriptions,
  writeAudit,
} from '../services/permissions.js'
import { recordStockMovement } from '../services/inventory.js'
import {
  assertBarcodeAvailable,
  ensureCategory,
  ensureCompany,
  normalizeBarcode,
} from '../services/masterData.js'
import { buildSnapshot } from '../services/snapshot.js'
import { sendStaffMessage } from '../services/pharmacistChat.js'

const uploadDir = path.resolve('uploads/products')
fs.mkdirSync(uploadDir, { recursive: true })

const imageUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || '.jpg'
      cb(null, `${req.params.id}${ext}`)
    },
  }),
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (!file.mimetype.startsWith('image/')) {
      return cb(new HttpError(400, 'Choose an image file'))
    }
    return cb(null, true)
  },
})

const productInput = z.object({
  storeId: z.string().min(1),
  name: z.string().trim().min(1).max(120),
  brand: z.string().trim().max(80).optional(),
  genericName: z.string().trim().max(120).optional(),
  strength: z.string().trim().max(40).optional(),
  category: z.string().trim().max(80).optional(),
  categoryId: z.string().trim().min(1).optional(),
  companyId: z.string().trim().min(1).optional(),
  companyName: z.string().trim().max(80).optional(),
  barcode: z.string().trim().max(64).optional().nullable(),
  price: z.number().min(0),
  unitLabel: z.string().trim().max(80).optional(),
  stock: z.number().int().min(0),
  rxRequired: z.boolean().optional(),
  sku: z.string().trim().max(40).optional(),
  description: z.string().max(500).optional(),
  batch: z.string().max(40).optional(),
  expiry: z.string().max(20).optional(),
  onlineSale: z.boolean().optional(),
  held: z.boolean().optional(),
  published: z.boolean().optional(),
  lowStockAlerts: z.boolean().optional(),
  imageUrl: z.string().max(500).optional(),
  medicineId: z.string().trim().min(1).optional(),
})

const chargeInput = z.object({
  storeId: z.string().min(1),
  serviceId: z.string().nullable().optional(),
  kind: z.enum(['DELIVERY', 'SERVICE', 'BFP']),
  label: z.string().trim().min(1).max(80),
  mode: z.enum(['FIXED', 'PERCENT']),
  amount: z.number().min(0),
  percentBase: z.enum([
    'PRODUCT_SUBTOTAL',
    'DELIVERY',
    'SERVICE',
    'PRODUCT_AND_DELIVERY',
    'SUBTOTAL_BEFORE_BFP',
  ]).nullable().optional(),
  deliveryType: z.enum(['standard', 'express', 'pickup']).nullable().optional(),
  minDistanceKm: z.number().min(0).nullable().optional(),
  maxDistanceKm: z.number().positive().nullable().optional(),
  perKmRate: z.number().min(0).nullable().optional(),
  active: z.boolean().optional(),
})

function rejectExpiredBatch(name: string, expiry?: string | null) {
  if (expiry && isExpired(expiry)) {
    throw new HttpError(
      400,
      `${name || 'This batch'} is expired and cannot be sold`,
      'EXPIRED',
    )
  }
}

/**
 * Checks that an expiry the admin typed can be read, and returns it as YYYY-MM-DD.
 * An unreadable value (e.g. "abc" or "13/99") is refused, because it would never count as expired.
 */
function cleanExpiry(name: string, expiry?: string | null): string | undefined {
  const raw = String(expiry ?? '').trim()
  if (!raw) return undefined
  if (!isValidExpiry(raw)) {
    throw new HttpError(400, `${name || 'This medicine'} has an invalid expiry date "${raw}". Use YYYY-MM-DD or MM/YY.`, 'INVALID_EXPIRY')
  }
  return normalizeExpiry(raw) ?? raw
}

function zodFail(error: unknown) {
  return error instanceof z.ZodError
    ? new HttpError(400, 'Check the form and try again')
    : error
}

export const adminRouter = Router()
adminRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

/** Staff/pharmacist reply into a patient MessageThread (admin Messages page). */
adminRouter.post('/messages/:threadId', async (req, res, next) => {
  try {
    const body = z
      .object({
        text: z.string().trim().min(1, 'Type a message first').max(1000),
      })
      .parse(req.body)
    const message = await sendStaffMessage({
      threadId: req.params.threadId,
      text: body.text,
      staffName: req.user!.name,
      actor: req.user!,
    })
    await writeAudit({
      actorId: req.user!.id,
      action: 'messages.reply',
      detail: `Replied in thread ${req.params.threadId}`,
    }).catch(() => undefined)
    res.status(201).json({ message })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.get('/snapshot', async (req, res) => {
  res.set('Cache-Control', 'no-store')
  res.json(await buildSnapshot(req.user!))
})

adminRouter.get('/products', async (req, res, next) => {
  try {
    const { page, pageSize, skip } = pageParams(
      req.query as Record<string, unknown>,
    )
    const q = String(req.query.q ?? '').trim()
    const storeId = String(req.query.storeId ?? '')
    const categoryId = String(req.query.categoryId ?? '').trim()
    const companyId = String(req.query.companyId ?? '').trim()
    const company = String(req.query.company ?? '').trim()
    const category = String(req.query.category ?? '').trim()
    const barcode = String(req.query.barcode ?? '').trim()
    const stockFilter = String(req.query.stockFilter ?? '').trim()
    const sort = String(req.query.sort ?? 'name_asc').trim()

    if (storeId) await assertStoreAccess(req.user!, storeId)

    const allowed = await accessibleStoreIds(req.user!)

    let lowThreshold = 12
    if (stockFilter === 'low') {
      const setting = await prisma.setting.findUnique({
        where: { id: 'default' },
        select: { lowStockThreshold: true },
      })
      lowThreshold = setting?.lowStockThreshold ?? 12
    }

    const where: Prisma.ProductWhereInput = {
      ...(allowed
        ? { storeId: { in: allowed.length ? allowed : ['__none__'] } }
        : {}),
      ...(storeId ? { storeId } : {}),
      ...(categoryId ? { categoryId } : {}),
      ...(companyId ? { companyId } : {}),
      ...(company
        ? {
            OR: [
              { company: { name: { equals: company, mode: 'insensitive' } } },
              { brand: { equals: company, mode: 'insensitive' } },
            ],
          }
        : {}),
      ...(category ? { category: { equals: category, mode: 'insensitive' } } : {}),
      ...(barcode ? { barcode } : {}),
      ...(stockFilter === 'out'
        ? { stock: { lte: 0 } }
        : stockFilter === 'in_stock'
          ? { stock: { gt: 0 } }
          : stockFilter === 'low'
            ? { lowStockAlerts: true, stock: { gt: 0, lte: lowThreshold } }
            : {}),
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { sku: { contains: q, mode: 'insensitive' } },
              { brand: { contains: q, mode: 'insensitive' } },
              { genericName: { contains: q, mode: 'insensitive' } },
              { category: { contains: q, mode: 'insensitive' } },
              { barcode: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    }

    const orderBy: Prisma.ProductOrderByWithRelationInput[] =
      sort === 'name_desc'
        ? [{ name: 'desc' }, { id: 'asc' }]
        : sort === 'stock_asc'
          ? [{ stock: 'asc' }, { id: 'asc' }]
          : sort === 'stock_desc'
            ? [{ stock: 'desc' }, { id: 'asc' }]
            : sort === 'price_asc'
              ? [{ price: 'asc' }, { id: 'asc' }]
              : sort === 'price_desc'
                ? [{ price: 'desc' }, { id: 'asc' }]
                : [{ name: 'asc' }, { id: 'asc' }]

    let total = 0
    let items = []
    if (stockFilter === 'expiring' || stockFilter === 'expired') {
      const candidates = await prisma.product.findMany({
        where: { ...where, stock: { gt: 0 } },
        include: { store: true, categoryRef: true, company: true },
        orderBy,
      })
      const filtered = candidates.filter((p) => {
        const exp = isExpired(p.expiry)
        if (stockFilter === 'expired') return exp
        if (exp) return false
        const parsed = new Date(p.expiry)
        if (Number.isNaN(parsed.getTime())) return false
        const days = Math.ceil((parsed.getTime() - Date.now()) / 86400000)
        return days >= 0 && days <= 90
      })
      total = filtered.length
      items = filtered.slice(skip, skip + pageSize)
    } else {
      const result = await Promise.all([
        prisma.product.count({ where }),
        prisma.product.findMany({
          where,
          include: { store: true, categoryRef: true, company: true },
          orderBy,
          skip,
          take: pageSize,
        }),
      ])
      total = result[0]
      items = result[1]
    }

  res.json({
    page,
    pageSize,
    total,
    pages: Math.max(1, Math.ceil(total / pageSize)),
    items: items.map((product) => ({
      id: product.id,
      storeId: product.storeId,
      storeName: product.store.name,
      name: product.name,
      brand: product.brand,
        genericName: product.genericName,
        strength: product.strength,
      category: product.category,
      categoryId: product.categoryId,
      companyId: product.companyId,
      companyName: product.company?.name || product.brand,
      barcode: product.barcode || '',
      price: money(product.price),
      unitLabel: product.unitLabel,
      sku: product.sku,
      stock: product.stock,
      batch: product.batch,
      expiry: product.expiry,
        expired: isExpired(product.expiry),
      held: product.held,
      onlineSale: product.onlineSale,
        published: product.published,
        outOfStock: product.stock <= 0,
      rxRequired: product.rxRequired,
      lowStockAlerts: product.lowStockAlerts,
      description: product.description,
      imageUrl: product.imageUrl,
    })),
  })
  } catch (error) {
    next(error)
  }
})

adminRouter.get('/products/export', async (req, res, next) => {
  try {
    const storeId = typeof req.query.storeId === 'string' ? req.query.storeId.trim() : ''
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : ''
    const categoryId = typeof req.query.categoryId === 'string' ? req.query.categoryId.trim() : ''

    if (storeId) await assertStoreAccess(req.user!, storeId)
    const allowed = await accessibleStoreIds(req.user!)

    const where: Record<string, unknown> = {}
    if (allowed) {
      where.storeId = storeId ? storeId : { in: allowed.length ? allowed : ['__none__'] }
    } else if (storeId) {
      where.storeId = storeId
    }

    if (categoryId) {
      where.categoryId = categoryId
    }

    if (q) {
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { genericName: { contains: q, mode: 'insensitive' } },
        { sku: { contains: q, mode: 'insensitive' } },
        { barcode: { contains: q, mode: 'insensitive' } },
        { brand: { contains: q, mode: 'insensitive' } },
      ]
    }

    const products = await prisma.product.findMany({
      where,
      include: {
        store: { select: { code: true } },
        company: { select: { name: true } },
        batches: {
          orderBy: [{ expiry: 'asc' }, { createdAt: 'desc' }],
          take: 1,
        },
      },
      orderBy: [{ storeId: 'asc' }, { name: 'asc' }],
      take: 5000,
    })

    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Medicines')
    sheet.columns = [
      { header: 'Medicine Name', key: 'name', width: 32 },
      { header: 'Generic Name', key: 'genericName', width: 24 },
      { header: 'Brand', key: 'brand', width: 20 },
      { header: 'Company', key: 'company', width: 22 },
      { header: 'Category', key: 'category', width: 20 },
      { header: 'Strength', key: 'strength', width: 14 },
      { header: 'Dosage Form', key: 'dosageForm', width: 16 },
      { header: 'Barcode', key: 'barcode', width: 18 },
      { header: 'Purchase Price (PKR)', key: 'costPrice', width: 20 },
      { header: 'Sale Price (PKR)', key: 'price', width: 18 },
      { header: 'Stock Quantity', key: 'stockQty', width: 15 },
      { header: 'Expiry Date', key: 'expiryDate', width: 14 },
      { header: 'Batch Number', key: 'batchNo', width: 16 },
      { header: 'Store Code', key: 'storeCode', width: 12 },
      { header: 'SKU', key: 'sku', width: 20 },
    ]

    for (const p of products) {
      const batch = p.batches[0]
      const cost = batch?.unitCost ?? p.costPrice
      sheet.addRow({
        name: p.name,
        genericName: p.genericName ?? '',
        brand: p.brand ?? '',
        company: p.company?.name ?? '',
        category: p.category ?? '',
        strength: p.strength ?? '',
        dosageForm: p.unitLabel ?? '',
        barcode: p.barcode ?? '',
        costPrice: cost !== null && cost !== undefined ? Number(cost) : '',
        price: Number(p.price),
        stockQty: p.stock,
        expiryDate: batch?.expiry || p.expiry || '',
        batchNo: batch?.batchNumber || p.batch || '',
        storeCode: p.store?.code ?? '',
        sku: p.sku,
      })
    }

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', 'attachment; filename="hera-medicines-export.xlsx"')
    await workbook.xlsx.write(res)
    res.end()
  } catch (error) {
    next(error)
  }
})

adminRouter.get('/categories', async (req, res, next) => {
  try {
    const master = await prisma.category.findMany({ orderBy: { name: 'asc' } })
    const allowed = await accessibleStoreIds(req.user!)
    const where: Prisma.ProductWhereInput = allowed
      ? { storeId: { in: allowed.length ? allowed : ['__none__'] } }
      : {}
    const rows = await prisma.product.findMany({
      where,
      select: { category: true },
      distinct: ['category'],
      orderBy: { category: 'asc' },
    })
    const defaults = ['Medicines', 'Vitamins', 'Supplements', 'Devices']
    const names = [
      ...new Set([
        ...defaults,
        ...master.map((row) => row.name),
        ...rows.map((row) => row.category).filter(Boolean),
      ]),
    ].sort((a, b) => a.localeCompare(b))
    res.json({
      categories: names,
      items: master.length
        ? master
        : names.map((name) => ({ id: name, name })),
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/categories', async (req, res, next) => {
  try {
    assertSuperAdmin(req.user!, 'Only Super Admin can create categories')
    const body = z.object({ name: z.string().trim().min(1).max(80) }).parse(req.body)
    const created = await prisma.category.upsert({
      where: { name: body.name },
      create: { name: body.name },
      update: {},
    })
    res.status(201).json({ category: created })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.patch('/categories/:id', async (req, res, next) => {
  try {
    assertSuperAdmin(req.user!, 'Only Super Admin can update categories')
    const body = z.object({ name: z.string().trim().min(1).max(80) }).parse(req.body)
    const existing = await prisma.category.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Category not found')
    const updated = await prisma.category.update({
      where: { id: existing.id },
      data: { name: body.name },
    })
    await prisma.product.updateMany({
      where: { categoryId: existing.id },
      data: { category: body.name },
    })
    res.json({ category: updated })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.delete('/categories/:id', async (req, res, next) => {
  try {
    assertSuperAdmin(req.user!, 'Only Super Admin can delete categories')
    const existing = await prisma.category.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Category not found')
    await prisma.product.updateMany({
      where: { categoryId: existing.id },
      data: { categoryId: null },
    })
    await prisma.category.delete({ where: { id: existing.id } })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.get('/companies', async (req, res, next) => {
  try {
    const q = String(req.query.q ?? '').trim()
    const items = await prisma.company.findMany({
      where: q ? { name: { contains: q, mode: 'insensitive' } } : undefined,
      orderBy: { name: 'asc' },
    })
    res.json({ companies: items, items })
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/companies', async (req, res, next) => {
  try {
    assertSuperAdmin(req.user!, 'Only Super Admin can manage companies')
    const body = z
      .object({
        name: z.string().trim().min(1).max(80),
        code: z.string().trim().max(40).optional(),
      })
      .parse(req.body)
    const created = await prisma.company.upsert({
      where: { name: body.name },
      create: { name: body.name, code: body.code || '' },
      update: { code: body.code || '' },
    })
    res.status(201).json({ company: created })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.patch('/companies/:id', async (req, res, next) => {
  try {
    assertSuperAdmin(req.user!, 'Only Super Admin can manage companies')
    const body = z
      .object({
        name: z.string().trim().min(1).max(80).optional(),
        code: z.string().trim().max(40).optional(),
      })
      .parse(req.body)
    const existing = await prisma.company.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Company not found')
    const updated = await prisma.company.update({
      where: { id: existing.id },
      data: {
        ...(body.name != null ? { name: body.name } : {}),
        ...(body.code != null ? { code: body.code } : {}),
      },
    })
    if (body.name) {
      await prisma.product.updateMany({
        where: { companyId: existing.id },
        data: { brand: body.name },
      })
    }
    res.json({ company: updated })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.delete('/companies/:id', async (req, res, next) => {
  try {
    assertSuperAdmin(req.user!, 'Only Super Admin can manage companies')
    const existing = await prisma.company.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Company not found')
    await prisma.product.updateMany({
      where: { companyId: existing.id },
      data: { companyId: null },
    })
    await prisma.company.delete({ where: { id: existing.id } })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/products', async (req, res, next) => {
  try {
    const body = productInput.parse(req.body)

    await assertStoreAccess(req.user!, body.storeId)
    rejectExpiredBatch(body.name, body.expiry)

    const sku =
      body.sku?.trim() ||
      `HER-${body.name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3).toUpperCase().padEnd(3, 'X')}-${Date.now().toString(36).slice(-4).toUpperCase()}`

    let categoryName = body.category || 'Medicines'
    let categoryId = body.categoryId || null
    if (categoryId) {
      const cat = await prisma.category.findUnique({ where: { id: categoryId } })
      if (!cat) throw new HttpError(400, 'Category not found')
      categoryName = cat.name
    } else {
      const ensured = await ensureCategory(categoryName)
      categoryId = ensured?.id ?? null
      if (ensured) categoryName = ensured.name
    }

    let companyId = body.companyId || null
    let brand = body.brand || 'hera.'
    if (companyId) {
      const company = await prisma.company.findUnique({ where: { id: companyId } })
      if (!company) throw new HttpError(400, 'Company not found')
      brand = company.name
    } else if (body.companyName || body.brand) {
      const company = await ensureCompany(body.companyName || body.brand)
      companyId = company?.id ?? null
      if (company) brand = company.name
    }

    const barcode = await normalizeBarcode(body.barcode)
    await assertBarcodeAvailable({ storeId: body.storeId, barcode })

    if (body.medicineId) {
      const medicine = await prisma.medicine.findUnique({ where: { id: body.medicineId } })
      if (!medicine) throw new HttpError(400, 'Medicine identity not found')
    }

    const created = await prisma.product.create({
      data: {
        storeId: body.storeId,
        sku,
        barcode,
        name: body.name,
        brand,
        genericName: body.genericName || '',
        strength: body.strength || '',
        category: categoryName,
        categoryId,
        companyId,
        medicineId: body.medicineId || null,
        price: dec(body.price),
        unitLabel: body.unitLabel || '1 unit',
        stock: body.stock,
        rxRequired: body.rxRequired ?? false,
        description: body.description ?? 'Added from the admin catalog.',
        batch: body.batch ?? 'NEW-26',
        expiry: body.expiry ?? '12/27',
        onlineSale: body.onlineSale ?? true,
        held: body.held ?? false,
        published: body.published ?? true,
        lowStockAlerts: body.lowStockAlerts ?? true,
        imageUrl: body.imageUrl ?? '',
      },
    })

    // Mirror import: seed a sellable batch so the mobile catalog stock matches portal stock.
    if (body.stock > 0) {
      const batchNumber = body.batch?.trim() || `NEW-${Date.now().toString(36).toUpperCase()}`
      const expiry = body.expiry ?? '12/27'
      await prisma.inventoryBatch.create({
        data: {
          productId: created.id,
          storeId: body.storeId,
          batchNumber,
          quantity: body.stock,
          expiry,
        },
      })
      await prisma.stockMovement.create({
        data: {
          productId: created.id,
          storeId: body.storeId,
          quantity: body.stock,
          reason: 'restock',
          note: 'Initial stock on create',
          userId: req.user!.id,
        },
      })
    }

    await writeAudit({
      actorId: req.user!.id,
      storeId: body.storeId,
      action: 'product.create',
      detail: `Added ${created.name} (${created.sku})`,
      meta: { sku: created.sku, price: body.price, stock: body.stock },
    })
    res.status(201).json({ id: created.id })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.patch('/products/:id', async (req, res, next) => {
  try {
    const existing = await prisma.product.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) throw new HttpError(404, 'Medicine not found')

    await assertStoreAccess(req.user!, existing.storeId)

    const patch = productInput.partial().parse(req.body)
    if (patch.storeId) await assertStoreAccess(req.user!, patch.storeId)
    const priceChanged = patch.price != null && patch.price !== money(existing.price)
    const stockChanged = patch.stock != null && patch.stock !== existing.stock
    // Price needs the price permission. Stock edits need an owner or a store manager.
    if (priceChanged) await assertStoreAccess(req.user!, existing.storeId, { requirePrice: true })
    if (stockChanged) await assertStoreAccess(req.user!, existing.storeId, { roles: ['OWNER', 'STORE_MANAGER'] })
    // Only the expiry text is checked here. An already-expired medicine can still be edited
    // (price, stock, hold) and an admin may record a past date; the shop simply cannot sell it.
    const patchExpiry = patch.expiry != null ? cleanExpiry(patch.name || existing.name, patch.expiry) : undefined

    type Plain = string | number | boolean | null
    const changes: Record<string, { from: Plain; to: Plain }> = {}
    const track = (field: string, from: Plain, to: Plain | undefined) => {
      if (to !== undefined && from !== to) changes[field] = { from, to }
    }
    track('name', existing.name, patch.name)
    track('brand', existing.brand, patch.brand)
    track('category', existing.category, patch.category)
    track('unitLabel', existing.unitLabel, patch.unitLabel)
    track('sku', existing.sku, patch.sku)
    track('barcode', existing.barcode || '', patch.barcode ?? undefined)
    track('batch', existing.batch, patch.batch)
    track('expiry', existing.expiry, patchExpiry)
    track('rxRequired', existing.rxRequired, patch.rxRequired)
    track('onlineSale', existing.onlineSale, patch.onlineSale)
    track('held', existing.held, patch.held)
    track('lowStockAlerts', existing.lowStockAlerts, patch.lowStockAlerts)
    track('storeId', existing.storeId, patch.storeId)
    const oldPrice = money(existing.price)

    let nextCategory = patch.category
    let nextCategoryId = patch.categoryId
    if (patch.categoryId) {
      const cat = await prisma.category.findUnique({ where: { id: patch.categoryId } })
      if (!cat) throw new HttpError(400, 'Category not found')
      nextCategory = cat.name
      nextCategoryId = cat.id
    } else if (patch.category != null) {
      const ensured = await ensureCategory(patch.category)
      nextCategoryId = ensured?.id
      nextCategory = ensured?.name ?? patch.category
    }

    let nextBrand = patch.brand
    let nextCompanyId = patch.companyId
    if (patch.companyId) {
      const company = await prisma.company.findUnique({ where: { id: patch.companyId } })
      if (!company) throw new HttpError(400, 'Company not found')
      nextBrand = company.name
      nextCompanyId = company.id
    } else if (patch.companyName != null || patch.brand != null) {
      const company = await ensureCompany(patch.companyName || patch.brand)
      nextCompanyId = company?.id
      if (company) nextBrand = company.name
    }

    const nextBarcode =
      patch.barcode !== undefined ? await normalizeBarcode(patch.barcode) : undefined
    if (nextBarcode !== undefined) {
      await assertBarcodeAvailable({
        storeId: patch.storeId || existing.storeId,
        barcode: nextBarcode,
        excludeProductId: existing.id,
      })
    }

    await prisma.product.update({
      where: { id: existing.id },
      data: {
        ...(patch.storeId ? { storeId: patch.storeId } : {}),
        ...(patch.name != null ? { name: patch.name } : {}),
        ...(nextBrand != null ? { brand: nextBrand } : {}),
        ...(patch.genericName != null ? { genericName: patch.genericName } : {}),
        ...(patch.strength != null ? { strength: patch.strength } : {}),
        ...(nextCategory != null ? { category: nextCategory } : {}),
        ...(nextCategoryId !== undefined ? { categoryId: nextCategoryId || null } : {}),
        ...(nextCompanyId !== undefined ? { companyId: nextCompanyId || null } : {}),
        ...(nextBarcode !== undefined ? { barcode: nextBarcode } : {}),
        ...(patch.price != null ? { price: dec(patch.price) } : {}),
        ...(patch.unitLabel != null ? { unitLabel: patch.unitLabel } : {}),
        // stock is not written here. A stock edit goes through the stock history below.
        ...(patch.rxRequired != null ? { rxRequired: patch.rxRequired } : {}),
        ...(patch.sku != null ? { sku: patch.sku } : {}),
        ...(patch.description != null ? { description: patch.description } : {}),
        ...(patch.batch != null ? { batch: patch.batch } : {}),
        ...(patchExpiry ? { expiry: patchExpiry } : {}),
        ...(patch.onlineSale != null ? { onlineSale: patch.onlineSale } : {}),
        ...(patch.held != null ? { held: patch.held } : {}),
        ...(patch.published != null ? { published: patch.published } : {}),
        ...(patch.lowStockAlerts != null
          ? { lowStockAlerts: patch.lowStockAlerts }
          : {}),
        ...(patch.imageUrl != null ? { imageUrl: patch.imageUrl } : {}),
      },
    })
    if (stockChanged && patch.stock != null) {
      await recordStockMovement({
        productId: existing.id,
        storeId: existing.storeId,
        quantity: patch.stock - existing.stock,
        reason: 'manual_adjustment',
        note: `Stock edited in the product form (${existing.stock} to ${patch.stock})`,
        userId: req.user!.id,
      })
      await writeAudit({
        actorId: req.user!.id,
        storeId: existing.storeId,
        action: 'stock.edit',
                detail: `${existing.name}: stock ${existing.stock} -> ${patch.stock}`,
        meta: { sku: existing.sku, from: existing.stock, to: patch.stock },
      })
    }
    if (priceChanged && patch.price != null) {
      await writeAudit({
        actorId: req.user!.id,
        storeId: existing.storeId,
        action: 'product.price',
                detail: `${existing.name}: price ${oldPrice} -> ${patch.price}`,
        meta: { sku: existing.sku, from: oldPrice, to: patch.price },
      })
    }
    if (Object.keys(changes).length > 0) {
      await writeAudit({
        actorId: req.user!.id,
        storeId: existing.storeId,
        action: 'product.update',
        detail: `${existing.name}: changed ${Object.keys(changes).join(', ')}`,
        meta: { sku: existing.sku, changes },
      })
    }
    res.status(204).end()
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.post('/products/:id/deactivate', async (req, res, next) => {
  try {
    const existing = await prisma.product.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) throw new HttpError(404, 'Medicine not found')

    await assertStoreAccess(req.user!, existing.storeId)

    await prisma.product.update({
      where: { id: existing.id },
      data: { held: true, onlineSale: false },
    })
    await writeAudit({
      actorId: req.user!.id,
      storeId: existing.storeId,
      action: 'product.hold',
      detail: `${existing.name} was deactivated`,
      meta: { sku: existing.sku },
    })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.delete('/products/:id', async (req, res, next) => {
  try {
    const existing = await prisma.product.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) throw new HttpError(404, 'Medicine not found')

    await assertStoreAccess(req.user!, existing.storeId)
    await writeAudit({
      actorId: req.user!.id,
      storeId: existing.storeId,
      action: 'product.delete',
      detail: `${existing.name} (${existing.sku}) was deleted`,
      meta: { sku: existing.sku, price: money(existing.price), stock: existing.stock },
    })
    await prisma.product.delete({ where: { id: existing.id } })

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/products/:id/restock', async (req, res, next) => {
  try {
    const body = z.object({
      quantity: z.number().int().positive(),
      batchNumber: z.string().max(40).optional(),
      expiry: z.string().max(20).optional(),
      note: z.string().max(200).optional(),
    }).parse(req.body)

    const existing = await prisma.product.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) throw new HttpError(404, 'Medicine not found')

    await assertStoreAccess(req.user!, existing.storeId, {
      roles: ['OWNER', 'STORE_MANAGER'],
    })

    const expiry = body.expiry || existing.expiry
    rejectExpiredBatch(existing.name, expiry)

    if (body.batchNumber || body.expiry) {
      await prisma.$transaction(async (tx) => {
        await tx.inventoryBatch.create({
          data: {
            productId: existing.id,
            storeId: existing.storeId,
            batchNumber:
              body.batchNumber ||
              existing.batch ||
              `RS-${Date.now().toString(36).toUpperCase()}`,
            quantity: body.quantity,
            expiry: expiry || '12/30',
          },
        })

        await tx.stockMovement.create({
          data: {
            productId: existing.id,
            storeId: existing.storeId,
            quantity: body.quantity,
            reason: 'restock',
            note: body.note || 'Manual restock',
            userId: req.user!.id,
          },
        })
      })

      const { syncProductStockFromBatches } = await import(
        '../services/inventory.js'
      )

      await syncProductStockFromBatches(existing.id)
    } else {
      await recordStockMovement({
        productId: existing.id,
        storeId: existing.storeId,
        quantity: body.quantity,
        reason: 'restock',
        note: body.note || 'Manual restock',
        userId: req.user!.id,
      })
    }

    const updated = await prisma.product.findUnique({
      where: { id: existing.id },
    })

    if (!updated) throw new HttpError(404, 'Medicine not found')

    await writeAudit({
      actorId: req.user!.id,
      storeId: existing.storeId,
      action: 'stock.restock',
      detail: `Restocked ${existing.name} by ${body.quantity}`,
    })

    await prisma.notice.create({
      data: {
        title: 'Restock recorded',
        body: `${body.quantity} units added to ${existing.name}.`,
        at: 'Just now',
        page: 'medicines',
      },
    })

    if (existing.stock <= 0 && updated.stock > 0) {
      const alerts = await prisma.stockAlert.findMany({
        where: {
          storeId: existing.storeId,
          sku: existing.sku,
          active: true,
        },
      })

      for (const alert of alerts) {
        await notifyCustomer({
          customerId: alert.customerId,
          type: 'stock',
          title: 'Back in stock',
          body: `${existing.name} is available again at your selected pharmacy.`,
          data: {
            productId: existing.id,
            storeId: existing.storeId,
            sku: existing.sku,
          },
        })
      }

      if (alerts.length) {
        await prisma.stockAlert.updateMany({
          where: { id: { in: alerts.map((alert) => alert.id) } },
          data: { active: false },
        })
      }
    }

    res.status(204).end()
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.post('/products/:id/image', (req, res, next) => {
  imageUpload.single('image')(req, res, async (uploadError) => {
    try {
      if (uploadError) throw uploadError

      const existing = await prisma.product.findUnique({
        where: { id: req.params.id },
      })

      if (!existing) throw new HttpError(404, 'Medicine not found')

      await assertStoreAccess(req.user!, existing.storeId)

      if (!req.file) throw new HttpError(400, 'Choose an image file')

      const imageUrl = `/uploads/products/${req.file.filename}`

      await prisma.product.update({
        where: { id: existing.id },
        data: { imageUrl },
      })

      res.json({ imageUrl })
    } catch (error) {
      next(error)
    }
  })
})

adminRouter.get('/services', async (req, res) => {
  const storeId = String(req.query.storeId ?? '')

  if (!storeId) throw new HttpError(400, 'Choose a store')

  await assertStoreAccess(req.user!, storeId)

  const [services, rules] = await Promise.all([
    prisma.service.findMany({
      where: { storeId },
      orderBy: { name: 'asc' },
    }),
    prisma.chargeRule.findMany({
      where: { storeId },
      orderBy: { kind: 'asc' },
    }),
  ])

  res.json({
    services,
    rules: rules.map((rule) => ({
      ...rule,
      amount: money(rule.amount),
      perKmRate: rule.perKmRate != null ? money(rule.perKmRate) : null,
    })),
  })
})

adminRouter.post('/services', async (req, res, next) => {
  try {
    const body = z.object({
      storeId: z.string().min(1),
      name: z.string().trim().min(1).max(80),
      description: z.string().max(240).optional(),
      active: z.boolean().optional(),
    }).parse(req.body)

    await assertStoreAccess(req.user!, body.storeId)

    const created = await prisma.service.create({
      data: {
        storeId: body.storeId,
        name: body.name,
        description: body.description ?? '',
        active: body.active ?? true,
      },
    })

    res.status(201).json(created)
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.delete('/services/:id', async (req, res, next) => {
  try {
    const existing = await prisma.service.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) throw new HttpError(404, 'Service not found')

    await assertStoreAccess(req.user!, existing.storeId)

    await prisma.service.delete({ where: { id: existing.id } })

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/charge-rules', async (req, res, next) => {
  try {
    const body = chargeInput.parse(req.body)

    await assertStoreAccess(req.user!, body.storeId)

    assertChargeRule({
      kind: body.kind as ChargeKind,
      label: body.label,
      mode: body.mode,
      amount: body.amount,
      percentBase: (body.percentBase ?? null) as PercentBase | null,
      deliveryType: body.deliveryType ?? null,
      minDistanceKm: body.kind === 'DELIVERY' ? (body.minDistanceKm ?? null) : null,
      maxDistanceKm: body.kind === 'DELIVERY' ? (body.maxDistanceKm ?? null) : null,
      perKmRate: body.kind === 'DELIVERY' ? (body.perKmRate ?? null) : null,
    })

    const created = await prisma.chargeRule.create({
      data: {
        storeId: body.storeId,
        serviceId: body.serviceId ?? null,
        kind: body.kind,
        label: body.label,
        mode: body.mode,
        amount: dec(body.amount),
        percentBase: body.mode === 'PERCENT'
          ? body.percentBase ?? null
          : null,
        deliveryType: body.deliveryType ?? null,
        minDistanceKm: body.kind === 'DELIVERY' ? (body.minDistanceKm ?? null) : null,
        maxDistanceKm: body.kind === 'DELIVERY' ? (body.maxDistanceKm ?? null) : null,
        perKmRate:
          body.kind === 'DELIVERY' && body.perKmRate != null
            ? dec(body.perKmRate)
            : null,
        active: body.active ?? true,
      },
    })

    res.status(201).json({ id: created.id })
  } catch (error) {
    next(
      error instanceof Error &&
      !(error instanceof HttpError) &&
      !(error instanceof z.ZodError)
        ? new HttpError(400, error.message)
        : zodFail(error),
    )
  }
})

adminRouter.patch('/charge-rules/:id', async (req, res, next) => {
  try {
    const body = chargeInput.omit({ storeId: true }).partial().parse(req.body)
    const existing = await prisma.chargeRule.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) throw new HttpError(404, 'Charge rule not found')

    await assertStoreAccess(req.user!, existing.storeId)

    const nextKind = (body.kind ?? existing.kind) as ChargeKind
    const nextLabel = body.label ?? existing.label
    const nextMode = body.mode ?? existing.mode
    const nextAmount = body.amount ?? money(existing.amount)
    const nextPercentBase =
      nextMode === 'PERCENT'
        ? ((body.percentBase !== undefined ? body.percentBase : existing.percentBase) as PercentBase | null)
        : null
    const nextDeliveryType =
      body.deliveryType !== undefined ? body.deliveryType : existing.deliveryType
    const nextMinDistanceKm =
      nextKind === 'DELIVERY'
        ? (body.minDistanceKm !== undefined ? body.minDistanceKm : existing.minDistanceKm)
        : null
    const nextMaxDistanceKm =
      nextKind === 'DELIVERY'
        ? (body.maxDistanceKm !== undefined ? body.maxDistanceKm : existing.maxDistanceKm)
        : null
    const nextPerKmRate =
      nextKind === 'DELIVERY'
        ? (body.perKmRate !== undefined
            ? body.perKmRate
            : existing.perKmRate != null
              ? money(existing.perKmRate)
              : null)
        : null

    assertChargeRule({
      kind: nextKind,
      label: nextLabel,
      mode: nextMode,
      amount: nextAmount,
      percentBase: nextPercentBase,
      deliveryType: nextDeliveryType,
      minDistanceKm: nextMinDistanceKm,
      maxDistanceKm: nextMaxDistanceKm,
      perKmRate: nextPerKmRate,
    })

    const updated = await prisma.chargeRule.update({
      where: { id: existing.id },
      data: {
        kind: nextKind,
        label: nextLabel,
        mode: nextMode,
        amount: dec(nextAmount),
        percentBase: nextPercentBase,
        deliveryType: nextDeliveryType,
        minDistanceKm: nextMinDistanceKm,
        maxDistanceKm: nextMaxDistanceKm,
        perKmRate: nextPerKmRate != null ? dec(nextPerKmRate) : null,
        active: body.active ?? existing.active,
      },
    })

    res.json({
      ...updated,
      amount: money(updated.amount),
      perKmRate: updated.perKmRate != null ? money(updated.perKmRate) : null,
    })
  } catch (error) {
    next(
      error instanceof Error &&
      !(error instanceof HttpError) &&
      !(error instanceof z.ZodError)
        ? new HttpError(400, error.message)
        : zodFail(error),
    )
  }
})

adminRouter.delete('/charge-rules/:id', async (req, res, next) => {
  try {
    const existing = await prisma.chargeRule.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) throw new HttpError(404, 'Charge rule not found')

    await assertStoreAccess(req.user!, existing.storeId)

    await prisma.chargeRule.delete({ where: { id: existing.id } })

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

const riderDocDir = path.resolve('uploads/riders')

async function mapRidersWithAssignments<
  T extends {
    id: string
    store?: { id: string; name: string } | null
    user?: { email?: string | null; phone?: string | null } | null
    idDocumentUrl?: string | null
    licenseDocumentUrl?: string | null
    vehicleDocumentUrl?: string | null
  },
>(riders: T[]) {
  const ids = riders.map((rider) => rider.id)
  const openOrders =
    ids.length === 0
      ? []
      : await prisma.order.findMany({
          where: {
            riderId: { in: ids },
            deliveryType: { not: 'pickup' },
            status: { in: ['placed', 'preparing', 'out_for_delivery'] },
          },
          select: {
            number: true,
            status: true,
            riderId: true,
            addressLine: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
        })

  const currentByRider = new Map<
    string,
    { number: string; status: string; addressLine: string }
  >()
  for (const order of openOrders) {
    if (!order.riderId || currentByRider.has(order.riderId)) continue
    currentByRider.set(order.riderId, {
      number: order.number,
      status: order.status,
      addressLine: order.addressLine,
    })
  }

  return riders.map((rider) => {
    const current = currentByRider.get(rider.id) ?? null
    const docBase = `/admin/riders/${encodeURIComponent(rider.id)}/documents`
    return {
      ...rider,
      email: rider.user?.email ?? '',
      preferredStoreName: rider.store?.name ?? null,
      storeName: rider.store?.name ?? null,
      idDocumentUrl: rider.idDocumentUrl ? `${docBase}/id` : '',
      licenseDocumentUrl: rider.licenseDocumentUrl ? `${docBase}/license` : '',
      vehicleDocumentUrl: rider.vehicleDocumentUrl ? `${docBase}/vehicle` : '',
      currentOrderNumber: current?.number ?? null,
      currentOrderStatus: current?.status ?? null,
      currentOrderAddress: current?.addressLine ?? null,
      isDelivering: Boolean(
        current && (current.status === 'preparing' || current.status === 'out_for_delivery'),
      ),
    }
  })
}

adminRouter.get('/riders', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '')
    const pendingOnly = String(req.query.pending ?? '') === '1'
    const statusRaw = String(req.query.status ?? '').trim().toLowerCase()
    const statusFilter =
      statusRaw === 'pending' || statusRaw === 'approved' || statusRaw === 'rejected' || statusRaw === 'all'
        ? statusRaw
        : pendingOnly
          ? 'pending'
          : ''

    /** Application inbox / directory: filter by approval status (optionally scoped to a store). */
    if (statusFilter) {
      if (storeId) await assertStoreAccess(req.user!, storeId)
      const allowed = storeId ? null : await accessibleStoreIds(req.user!)

      const riders = await prisma.rider.findMany({
        where: {
          ...(statusFilter === 'all' ? {} : { approvalStatus: statusFilter }),
          ...(storeId
            ? { storeId }
            : allowed
              ? { storeId: { in: allowed.length ? allowed : ['__none__'] } }
              : {}),
        },
        include: {
          store: { select: { id: true, name: true } },
          user: { select: { id: true, email: true, phone: true } },
        },
        orderBy: [{ createdAt: 'desc' }],
      })

      res.json({ riders: await mapRidersWithAssignments(riders) })
      return
    }

    if (!storeId) throw new HttpError(400, 'Choose a store')

    await assertStoreAccess(req.user!, storeId)

    const riders = await prisma.rider.findMany({
      where: { storeId },
      include: {
        store: { select: { id: true, name: true } },
        user: { select: { email: true, phone: true } },
      },
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
    })

    res.json({ riders: await mapRidersWithAssignments(riders) })
  } catch (error) {
    next(error)
  }
})

adminRouter.get('/riders/:id/documents/:kind', async (req, res, next) => {
  try {
    const kind = String(req.params.kind || '').toLowerCase()
    if (kind !== 'id' && kind !== 'license' && kind !== 'vehicle') {
      throw new HttpError(404, 'Document not found')
    }
    const rider = await prisma.rider.findUnique({ where: { id: req.params.id } })
    if (!rider) throw new HttpError(404, 'Rider not found')
    if (rider.storeId) {
      await assertStoreAccess(req.user!, rider.storeId)
    } else if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an admin can view unassigned rider applications')
    }
    const stored =
      kind === 'id'
        ? rider.idDocumentUrl
        : kind === 'license'
          ? rider.licenseDocumentUrl
          : rider.vehicleDocumentUrl
    if (!stored) throw new HttpError(404, 'Document not found')
    const absolute = resolveUploadPath(stored, riderDocDir)
    sendPrivateFile(res, absolute, `${rider.id}-${kind}`)
  } catch (error) {
    next(error)
  }
})

adminRouter.get('/riders/:id', async (req, res, next) => {
  try {
    const rider = await prisma.rider.findUnique({
      where: { id: req.params.id },
      include: {
        store: { select: { id: true, name: true, address: true } },
        user: { select: { id: true, email: true, phone: true } },
      },
    })
    if (!rider) throw new HttpError(404, 'Rider not found')
    if (rider.storeId) {
      await assertStoreAccess(req.user!, rider.storeId)
    } else if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an admin can view unassigned rider applications')
    }

    const orders = await prisma.order.findMany({
      where: { riderId: rider.id },
      orderBy: { createdAt: 'desc' },
      take: 75,
      select: {
        number: true,
        status: true,
        total: true,
        paymentLabel: true,
        paymentStatus: true,
        addressLine: true,
        deliveryType: true,
        createdAt: true,
        codExpectedAmount: true,
        codCollectedAmount: true,
        codCollectedAt: true,
        codCollectionNote: true,
        customer: { select: { name: true, phone: true } },
        store: { select: { id: true, name: true } },
        activities: {
          where: {
            OR: [
              { label: { contains: 'reject', mode: 'insensitive' } },
              { label: { contains: 'assign', mode: 'insensitive' } },
              { label: { contains: 'deliver', mode: 'insensitive' } },
              { label: { contains: 'pickup', mode: 'insensitive' } },
              { label: { contains: 'confirm', mode: 'insensitive' } },
            ],
          },
          orderBy: { createdAt: 'desc' },
          take: 12,
          select: { label: true, detail: true, actor: true, createdAt: true },
        },
      },
    })

    const [mapped] = await mapRidersWithAssignments([rider])
    res.json({
      rider: mapped,
      orders: orders.map((order) => ({
        number: order.number,
        status: order.status,
        total: money(order.total),
        paymentLabel: order.paymentLabel,
        paymentStatus: order.paymentStatus,
        addressLine: order.addressLine,
        deliveryType: order.deliveryType,
        createdAt: order.createdAt.toISOString(),
        customerName: order.customer.name,
        customerPhone: order.customer.phone,
        storeName: order.store.name,
        storeId: order.store.id,
        codExpectedAmount: order.codExpectedAmount != null ? money(order.codExpectedAmount) : null,
        codCollectedAmount: order.codCollectedAmount != null ? money(order.codCollectedAmount) : null,
        codCollectedAt: order.codCollectedAt?.toISOString() ?? null,
        codCollectionNote: order.codCollectionNote,
        activities: order.activities.map((item) => ({
          label: item.label,
          detail: item.detail,
          actor: item.actor,
          createdAt: item.createdAt.toISOString(),
        })),
      })),
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/riders/:id/approve', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        isPrimary: z.boolean().optional(),
      })
      .parse(req.body)

    await assertStoreAccess(req.user!, body.storeId)

    const existing = await prisma.rider.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Rider application not found')

    if (body.isPrimary) {
      await prisma.rider.updateMany({
        where: { storeId: body.storeId, isPrimary: true },
        data: { isPrimary: false },
      })
    }

    const updated = await prisma.rider.update({
      where: { id: existing.id },
      data: {
        storeId: body.storeId,
        approvalStatus: 'approved',
        active: true,
        isPrimary: body.isPrimary ?? existing.isPrimary,
        rejectedReason: '',
        reviewedAt: new Date(),
      },
      include: { user: { select: { id: true, email: true } } },
    })

    if (updated.userId) {
      await prisma.user.update({
        where: { id: updated.userId },
        data: { storeId: body.storeId },
      })
    }

    await prisma.notice.create({
      data: {
        title: 'Rider approved',
        body: `${updated.name} can now sign in and take orders for the assigned pharmacy.`,
        at: 'Just now',
        page: 'riders',
      },
    }).catch(() => undefined)

    res.json(updated)
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.post('/riders/:id/reject', async (req, res, next) => {
  try {
    const body = z
      .object({
        reason: z.string().trim().max(300).optional(),
      })
      .parse(req.body)

    const existing = await prisma.rider.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Rider application not found')

    if (existing.storeId) {
      await assertStoreAccess(req.user!, existing.storeId)
    } else if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an admin can reject unassigned rider applications')
    }

    const updated = await prisma.rider.update({
      where: { id: existing.id },
      data: {
        approvalStatus: 'rejected',
        active: false,
        rejectedReason: body.reason ?? 'Documents were not accepted',
        reviewedAt: new Date(),
      },
    })

    res.json(updated)
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.post('/riders', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        name: z.string().trim().min(1).max(80),
        phone: z.string().trim().max(40).optional(),
        vehicle: z.string().trim().max(40).optional(),
        notes: z.string().trim().max(240).optional(),
        active: z.boolean().optional(),
        isPrimary: z.boolean().optional(),
        email: z.string().trim().email().optional(),
        password: z.string().min(6).max(120).optional(),
        /**
         * When true, rider stays pending until Admin approves (secure workflow).
         * Default false preserves store-desk create which activates immediately.
         */
        requireApproval: z.boolean().optional(),
      })
      .parse(req.body)

    await assertStoreAccess(req.user!, body.storeId)

    const requireApproval = body.requireApproval === true
    if (requireApproval && (!body.email || !body.password)) {
      throw new HttpError(400, 'Pending riders need a login email and password (min 6 characters)')
    }

    if (body.isPrimary && !requireApproval) {
      await prisma.rider.updateMany({
        where: { storeId: body.storeId, isPrimary: true },
        data: { isPrimary: false },
      })
    }

    const phone = (body.phone ?? '').trim()
    if (phone) {
      const phoneTaken = await prisma.rider.findFirst({
        where: { phone, NOT: { approvalStatus: 'rejected' } },
        select: { id: true },
      })
      if (phoneTaken) throw new HttpError(409, 'That phone number is already linked to a rider')
    }

    let userId: string | null = null
    if (body.email && body.password) {
      const email = body.email.toLowerCase()
      const existingUser = await prisma.user.findUnique({ where: { email } })
      if (existingUser) throw new HttpError(409, 'That email is already in use')
      const { hashPassword } = await import('../lib/auth.js')
      const passwordHash = await hashPassword(body.password)
      const riderUser = await prisma.user.create({
        data: {
          email,
          passwordHash,
          name: body.name,
          phone,
          role: 'RIDER',
          storeId: body.storeId,
        },
      })
      userId = riderUser.id
    }

    const created = await prisma.rider.create({
      data: {
        storeId: body.storeId,
        userId,
        name: body.name,
        phone,
        vehicle: body.vehicle?.trim() || 'Bike',
        notes: body.notes ?? '',
        active: requireApproval ? false : (body.active ?? true),
        isPrimary: requireApproval ? false : (body.isPrimary ?? false),
        approvalStatus: requireApproval ? 'pending' : 'approved',
        reviewedAt: requireApproval ? null : new Date(),
      },
    })

    await prisma.notice
      .create({
        data: {
          title: requireApproval ? 'Rider created â€” pending approval' : 'Rider created',
          body: requireApproval
            ? `${created.name} was added by admin and waits for approval before delivering.`
            : `${created.name} was added and approved for the assigned pharmacy.`,
          at: 'Just now',
          page: 'riders',
        },
      })
      .catch(() => undefined)

    res.status(201).json(created)
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.patch('/riders/:id', async (req, res, next) => {
  try {
    const existing = await prisma.rider.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) throw new HttpError(404, 'Rider not found')
    if (!existing.storeId) throw new HttpError(400, 'Approve and assign this rider to a store first')

    await assertStoreAccess(req.user!, existing.storeId)

    const body = z.object({
        name: z.string().trim().min(1).max(80).optional(),
        phone: z.string().trim().max(40).optional(),
        vehicle: z.string().trim().max(40).optional(),
        notes: z.string().trim().max(240).optional(),
        active: z.boolean().optional(),
      isPrimary: z.boolean().optional(),
      email: z.string().trim().email().optional(),
      password: z.string().min(6).max(120).optional(),
    }).parse(req.body)

    if (body.isPrimary) {
      await prisma.rider.updateMany({
        where: { storeId: existing.storeId, isPrimary: true, NOT: { id: existing.id } },
        data: { isPrimary: false },
      })
    }

    let userId = existing.userId
    if (body.email && body.password) {
      const email = body.email.toLowerCase()
      const { hashPassword } = await import('../lib/auth.js')
      const passwordHash = await hashPassword(body.password)
      if (userId) {
        await prisma.user.update({
          where: { id: userId },
          data: {
            email,
            passwordHash,
            ...(body.name != null ? { name: body.name } : {}),
            ...(body.phone != null ? { phone: body.phone } : {}),
          },
        })
      } else {
        const clash = await prisma.user.findUnique({ where: { email } })
        if (clash) throw new HttpError(409, 'That email is already in use')
        const riderUser = await prisma.user.create({
          data: {
            email,
            passwordHash,
            name: body.name ?? existing.name,
            phone: body.phone ?? existing.phone,
            role: 'RIDER',
            storeId: existing.storeId,
          },
        })
        userId = riderUser.id
      }
    }

    const updated = await prisma.rider.update({
      where: { id: existing.id },
      data: {
        ...(body.name != null ? { name: body.name } : {}),
        ...(body.phone != null ? { phone: body.phone } : {}),
        ...(body.vehicle != null
          ? { vehicle: body.vehicle.trim() || 'Bike' }
          : {}),
        ...(body.notes != null ? { notes: body.notes } : {}),
        ...(body.active != null ? { active: body.active } : {}),
        ...(body.isPrimary != null ? { isPrimary: body.isPrimary } : {}),
        ...(userId !== existing.userId ? { userId } : {}),
      },
    })

    res.json(updated)
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.delete('/riders/:id', async (req, res, next) => {
  try {
    const existing = await prisma.rider.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) throw new HttpError(404, 'Rider not found')
    if (!existing.storeId) throw new HttpError(400, 'This rider is not assigned to a store yet')

    await assertStoreAccess(req.user!, existing.storeId)

    await prisma.rider.delete({ where: { id: existing.id } })

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/orders/:number/status', async (req, res, next) => {
  try {
    const body = z.object({
      status: z.enum([
        'placed',
        'preparing',
        'ready_for_pickup',
        'collected',
        'out_for_delivery',
        'delivered',
        'cancelled',
      ]),
      cancelReason: z.string().max(300).optional(),
      refundReason: z.string().max(300).optional(),
      refundAmount: z.number().min(0).optional(),
    }).parse(req.body)

    const order = await prisma.order.findUnique({
      where: { number: req.params.number },
      include: {
        store: true,
        items: true,
        deliveryProofs: { select: { id: true } },
      },
    })

    if (!order) throw new HttpError(404, 'Order not found')

    const access = await assertStoreAccess(req.user!, order.storeId, {
      roles: ['OWNER', 'STORE_MANAGER', 'ORDER_STAFF'],
    })

    if (!canManageOrders(access.deskRole) && req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Your role cannot update orders')
    }

    if (order.status === body.status) {
      throw new HttpError(409, `Order is already ${body.status.replaceAll('_', ' ')}`, 'STATUS_UNCHANGED')
    }

    assertStatusTransition(order.deliveryType, order.status, body.status)

    // Same delivery-completion gates as the rider deliver path (env-driven).
    // No undocumented admin bypass â€” incomplete OTP/POD must be completed first.
    if (body.status === 'delivered' && order.deliveryType !== 'pickup') {
      assertOtpReadyForDelivery(order)
      const evidence = await countPodEvidence(order.id)
      assertProofReadyForDelivery(order.id, evidence.total, {
        photo: evidence.photo,
        signature: evidence.signature,
        gpsVerified: evidence.gpsVerified,
      })
    }

    if (
      body.status === 'cancelled' &&
      body.refundAmount &&
      body.refundAmount > 0
    ) {
      await assertStoreAccess(req.user!, order.storeId, {
        requireRefund: true,
      })
    }

    const isCod =
      /cash on delivery|^cod$/i.test(order.paymentLabel || '') || order.paymentStatus === 'unpaid'
    const markCodCollected =
      isCod &&
      order.paymentStatus === 'unpaid' &&
      (body.status === 'delivered' || body.status === 'collected')

    // Optimistic lock so admin and rider updates cannot silently overwrite each other.
    // COD payment flip is included in the same locked write (no second update).
    const locked = await prisma.order.updateMany({
      where: { id: order.id, status: order.status },
      data: {
        status: body.status,
        ...(body.status === 'delivered' ? { deliveredAt: new Date() } : {}),
        ...(body.cancelReason != null
          ? { cancelReason: body.cancelReason }
          : {}),
        ...(body.refundReason != null
          ? { refundReason: body.refundReason }
          : {}),
        ...(body.refundAmount != null
          ? {
              refundAmount: dec(body.refundAmount),
              paymentStatus: body.refundAmount >= money(order.total)
                ? 'refunded'
                : 'partially_refunded',
            }
          : markCodCollected
            ? {
                paymentStatus: 'paid' as const,
                // Keep COD wallet ops consistent with the rider deliver path.
                codCollectedAmount:
                  order.codCollectedAmount ??
                  order.codExpectedAmount ??
                  order.total,
                codCollectedAt: order.codCollectedAt ?? new Date(),
                codCollectionNote:
                  order.codCollectionNote?.trim() ||
                  'Collected / confirmed by admin on status update',
              }
            : {}),
      },
    })
    if (locked.count !== 1) {
      throw new HttpError(
        409,
        'This order was updated elsewhere. Refresh and try again.',
        'STATUS_CONFLICT',
      )
    }

    await prisma.orderActivity.create({
      data: {
        orderId: order.id,
                label: `Status: ${body.status.replaceAll('_', ' ')}`,
        detail: body.cancelReason || body.refundReason || '',
        actor: req.user!.name,
      },
    })

    if (body.status === 'cancelled' && order.status !== 'cancelled') {
      for (const item of order.items) {
        if (!item.productId) continue

        await recordStockMovement({
          productId: item.productId,
          storeId: order.storeId,
          quantity: item.quantity,
          reason: 'cancellation_release',
          orderNumber: order.number,
          userId: req.user!.id,
          note: body.cancelReason || 'Order cancelled',
        })
      }
    }
    if (body.status === 'cancelled' && order.status !== 'cancelled') {
      await writeAudit({
        actorId: req.user!.id,
        storeId: order.storeId,
        action: 'order.cancel',
        detail: `${order.number} cancelled`,
        meta: { from: order.status, reason: body.cancelReason ?? '' },
      })
    }
    if (body.refundAmount && body.refundAmount > 0) {
      await writeAudit({
        actorId: req.user!.id,
        storeId: order.storeId,
        action: 'order.refund',
        detail: `Refund ${body.refundAmount} on ${order.number}`,
        meta: { reason: body.refundReason ?? '' },
      })
      await notifyCustomer({
        customerId: order.customerId,
        type: 'refund',
        title: 'Refund update',
        body: `A refund was recorded for ${order.number}. Open the order for details.`,
        data: { orderNumber: order.number, kind: 'refund', status: 'refunded' },
      })
    }

    if (markCodCollected) {
      await notifyCustomer({
        customerId: order.customerId,
        type: 'payment',
        title: 'Payment recorded',
        body: `Payment for ${order.number} was recorded.`,
        data: { orderNumber: order.number, status: 'paid', kind: 'cod_collected' },
      })
    }

    const titles: Record<string, string> = {
      preparing: 'Order preparing',
      ready_for_pickup: 'Ready for pickup',
      collected: 'Order collected',
      out_for_delivery: 'Out for delivery',
      delivered: 'Order delivered',
      cancelled: 'Order cancelled',
    }

    if (titles[body.status]) {
      await notifyCustomer({
        customerId: order.customerId,
        type: 'order',
        title: titles[body.status],
        body:
          body.status === 'ready_for_pickup'
            ? `${order.number} is ready at ${order.store.name} (${order.store.address}). Open until ${order.store.openUntil}.`
            : body.status === 'cancelled'
              ? `${order.number} was cancelled.${body.cancelReason ? ` ${body.cancelReason}` : ''}`
              : `${order.number} is now ${body.status.replaceAll('_', ' ')}.`,
        data: { orderNumber: order.number, status: body.status },
      })
    }

    res.status(204).end()
  } catch (error) {
    next(zodFail(error))
  }
})

/** Manually assign (or reassign) a delivery order to an active approved store rider. */
adminRouter.post('/orders/:number/assign-rider', async (req, res, next) => {
  try {
    const body = z
      .object({
        riderId: z.string().trim().min(1),
      })
      .parse(req.body)

    const order = await prisma.order.findUnique({
      where: { number: req.params.number },
      include: { store: true, rider: true },
    })
    if (!order) throw new HttpError(404, 'Order not found')

    if (order.deliveryType === 'pickup') {
      throw new HttpError(400, 'Pickup orders are not assigned to riders')
    }
    // Delivery can still need a rider after pharmacy readiness / pickup stages.
    const assignableStatuses = [
      'placed',
      'preparing',
      'ready_for_pickup',
      'collected',
      'out_for_delivery',
    ] as const
    if (!assignableStatuses.includes(order.status as (typeof assignableStatuses)[number])) {
      throw new HttpError(
        400,
        'Only active delivery orders can be assigned a rider',
      )
    }

    const access = await assertStoreAccess(req.user!, order.storeId, {
      roles: ['OWNER', 'STORE_MANAGER', 'ORDER_STAFF'],
    })
    if (!canManageOrders(access.deskRole) && req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Your role cannot assign riders to orders')
    }

    const rider = await prisma.rider.findFirst({
      where: {
        id: body.riderId,
        storeId: order.storeId,
        active: true,
        approvalStatus: 'approved',
      },
    })
    if (!rider) {
      throw new HttpError(400, 'Choose an active approved rider for this pharmacy')
    }
    if (!rider.isOnline) {
      throw new HttpError(400, 'Rider is offline and cannot be assigned new deliveries', 'RIDER_OFFLINE')
    }
    if (rider.onBreak) {
      throw new HttpError(400, 'Rider is on break and cannot be assigned new deliveries', 'RIDER_ON_BREAK')
    }
    if (order.riderId === rider.id) {
      throw new HttpError(400, 'This rider is already assigned to the order')
    }

    const previousRiderId = order.riderId
    const locked = await prisma.order.updateMany({
      where: {
        id: order.id,
        status: order.status,
        riderId: previousRiderId,
      },
      data: { riderId: rider.id },
    })
    if (locked.count !== 1) {
      throw new HttpError(
        409,
        'This order was updated elsewhere. Refresh and try again.',
        'STATUS_CONFLICT',
      )
    }

    await prisma.orderActivity.create({
      data: {
        orderId: order.id,
        label: previousRiderId ? 'Rider reassigned' : 'Rider assigned',
        detail: rider.name,
        actor: req.user!.name,
      },
    })

    if (previousRiderId && previousRiderId !== rider.id) {
      await revokeActionableRiderOrderNotifications(previousRiderId, order.number).catch(() => undefined)
    }

    await notifyRiderInbox({
      riderId: rider.id,
      userId: rider.userId,
      type: 'order',
      title: previousRiderId ? 'Order reassigned to you' : 'New delivery order',
      body: `${order.number} at ${order.store.name} â€” confirm, pick up the medicine, then deliver to the customer.`,
      data: {
        orderNumber: order.number,
        storeId: order.storeId,
        status: order.status,
        action: 'confirm',
      },
    })

    if (previousRiderId && previousRiderId !== rider.id) {
      const previous = await prisma.rider.findUnique({
        where: { id: previousRiderId },
        select: { id: true, userId: true },
      })
      if (previous) {
        await notifyRiderInbox({
          riderId: previous.id,
          userId: previous.userId,
          type: 'order',
          title: 'Order reassigned',
          body: `${order.number} was reassigned to another rider.`,
          data: {
            orderNumber: order.number,
            storeId: order.storeId,
            status: order.status,
            action: 'reassigned_away',
          },
        })
      }
    }

    await writeAudit({
      actorId: req.user!.id,
      storeId: order.storeId,
      action: 'order.assign_rider',
      detail: `Assigned ${rider.name} to ${order.number}`,
      meta: { riderId: rider.id, previousRiderId },
    }).catch(() => undefined)

    res.json({
      number: order.number,
      status: order.status,
      riderId: rider.id,
      riderName: rider.name,
      previousRiderId,
    })
  } catch (error) {
    next(zodFail(error))
  }
})

function parseExceptionDetail(raw: string) {
  const match = raw.match(/^\[rider:([^\]]+)\]\s*(.*)$/s)
  if (!match) {
    return { reportedRiderId: null as string | null, detail: raw }
  }
  return { reportedRiderId: match[1], detail: match[2] || raw }
}

/** Recent delivery exceptions reported by riders (from OrderActivity). */
adminRouter.get('/delivery-exceptions', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()
    if (storeId) await assertStoreAccess(req.user!, storeId)

    const allowed = storeId ? [storeId] : await accessibleStoreIds(req.user!)
    // null = platform ADMIN (all stores); empty array = staff with no stores.
    if (allowed && allowed.length === 0) {
      res.json({ exceptions: [] })
      return
    }

    const activities = await prisma.orderActivity.findMany({
      where: {
        label: 'Delivery exception',
        order: {
          ...(allowed ? { storeId: { in: allowed } } : {}),
        },
      },
      include: {
        order: {
          select: {
            number: true,
            status: true,
            storeId: true,
            riderId: true,
            rider: { select: { name: true } },
            customer: { select: { name: true, phone: true } },
            addressLine: true,
            activities: {
              where: { label: 'Exception acknowledged' },
              orderBy: { createdAt: 'desc' },
              take: 1,
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    })

    res.json({
      exceptions: activities.map((row) => {
        const parsed = parseExceptionDetail(row.detail)
        const ack = row.order.activities[0]
        return {
          id: row.id,
          orderNumber: row.order.number,
          orderStatus: row.order.status,
          storeId: row.order.storeId,
          riderId: row.order.riderId,
          reportedRiderId: parsed.reportedRiderId,
          riderName: row.actor || row.order.rider?.name || 'â€”',
          customerName: row.order.customer.name,
          customerPhone: row.order.customer.phone,
          addressLine: row.order.addressLine,
          detail: parsed.detail,
          actor: row.actor,
          createdAt: row.createdAt.toISOString(),
          resolution: ack
            ? {
                status: 'acknowledged',
                reason: ack.detail,
                actor: ack.actor,
                resolvedAt: ack.createdAt.toISOString(),
              }
            : null,
        }
      }),
    })
  } catch (error) {
    next(error)
  }
})

/**
 * Acknowledge a delivery exception without changing order status.
 * Uses OrderActivity (no new table). Does not mark the order delivered.
 */
adminRouter.post('/orders/:number/acknowledge-exception', async (req, res, next) => {
  try {
    const body = z
      .object({
        note: z.string().trim().min(3).max(500),
        exceptionId: z.string().trim().min(1).optional(),
      })
      .parse(req.body)

    const order = await prisma.order.findUnique({
      where: { number: req.params.number },
      select: { id: true, number: true, storeId: true, status: true },
    })
    if (!order) throw new HttpError(404, 'Order not found')

    const access = await assertStoreAccess(req.user!, order.storeId, {
      roles: ['OWNER', 'STORE_MANAGER', 'ORDER_STAFF'],
    })
    if (!canManageOrders(access.deskRole) && req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Your role cannot resolve delivery exceptions')
    }

    if (body.exceptionId) {
      const exception = await prisma.orderActivity.findFirst({
        where: { id: body.exceptionId, orderId: order.id, label: 'Delivery exception' },
      })
      if (!exception) throw new HttpError(404, 'Exception record not found for this order')
    }

    const activity = await prisma.orderActivity.create({
      data: {
        orderId: order.id,
        label: 'Exception acknowledged',
        detail: body.exceptionId
          ? `[exception:${body.exceptionId}] ${body.note}`
          : body.note,
        actor: req.user!.name,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: order.storeId,
      action: 'order.exception_ack',
      detail: `Acknowledged exception on ${order.number}`,
      meta: { exceptionId: body.exceptionId ?? null, orderStatus: order.status },
    }).catch(() => undefined)

    res.json({
      ok: true,
      orderNumber: order.number,
      orderStatus: order.status,
      resolution: {
        id: activity.id,
        status: 'acknowledged',
        reason: body.note,
        actor: req.user!.name,
        resolvedAt: activity.createdAt.toISOString(),
      },
    })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.get('/cod/submissions', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()
    if (storeId) await assertStoreAccess(req.user!, storeId)
    const allowed = storeId ? [storeId] : await accessibleStoreIds(req.user!)
    if (allowed && allowed.length === 0) {
      res.json({ submissions: [] })
      return
    }
    const submissions = await listAdminCodSubmissions(allowed)
    res.json({ submissions })
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/cod/submissions/:id/reconcile', async (req, res, next) => {
  try {
    const body = z
      .object({
        verifiedAmount: z.number().finite().nonnegative(),
        note: z.string().trim().max(500).optional(),
        action: z.enum(['reconcile', 'reject']).default('reconcile'),
      })
      .parse(req.body)

    const submission = await prisma.codCashSubmission.findUnique({
      where: { id: req.params.id },
      select: { storeId: true },
    })
    if (!submission) throw new HttpError(404, 'COD submission not found')

    const access = await assertStoreAccess(req.user!, submission.storeId, {
      roles: ['OWNER', 'STORE_MANAGER'],
    })
    if (req.user!.role !== 'ADMIN' && access.deskRole === 'ORDER_STAFF') {
      throw new HttpError(403, 'Order staff cannot reconcile COD cash')
    }

    const allowed = await accessibleStoreIds(req.user!)
    const result = await reconcileCodSubmission({
      submissionId: req.params.id,
      adminId: req.user!.id,
      verifiedAmount: body.verifiedAmount,
      note: body.note,
      action: body.action,
      allowedStoreIds: allowed,
    })

    if (body.action === 'reconcile' && result.amountVerified > 0) {
      await prisma.$transaction((tx) =>
        postCodReconcileJournal(tx, {
          storeId: submission.storeId,
          submissionId: result.id,
          amount: dec2(result.amountVerified),
          userId: req.user!.id,
        }),
      )
    }

    await writeAudit({
      actorId: req.user!.id,
      storeId: submission.storeId,
      action: 'cod.reconcile',
      detail: `${result.reference} Â· ${result.status}`,
      meta: {
        submissionId: result.id,
        discrepancy: result.discrepancy,
        verifiedAmount: result.amountVerified,
      },
    }).catch(() => undefined)

    res.json({ reconciliation: result })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.get('/orders/:number/delivery-proofs', async (req, res, next) => {
  try {
    const order = await prisma.order.findUnique({
      where: { number: req.params.number },
      include: {
        deliveryProofs: {
          orderBy: { createdAt: 'desc' },
          include: { rider: { select: { id: true, name: true } } },
        },
      },
    })
    if (!order) throw new HttpError(404, 'Order not found')
    await assertStoreAccess(req.user!, order.storeId)
    res.json({
      orderNumber: order.number,
      deliveryVerification: {
        otpVerified: Boolean(order.deliveryOtpVerifiedAt),
        otpVerifiedAt: order.deliveryOtpVerifiedAt?.toISOString() ?? null,
        deliveredAt: order.deliveredAt?.toISOString() ?? null,
        podLat: order.podLat ?? null,
        podLng: order.podLng ?? null,
        podGpsVerified: order.podGpsVerified,
        podGpsDistanceM: order.podGpsDistanceM ?? null,
        deliveryFailedAt: order.deliveryFailedAt?.toISOString() ?? null,
        deliveryFailReason: order.deliveryFailReason || '',
      },
      proofs: order.deliveryProofs.map((proof) => ({
        id: proof.id,
        kind: proof.kind,
        riderId: proof.riderId,
        riderName: proof.rider.name,
        mimeType: proof.mimeType,
        byteSize: proof.byteSize,
        lat: proof.lat,
        lng: proof.lng,
        gpsVerified: proof.gpsVerified,
        gpsDistanceM: proof.gpsDistanceM,
        note: proof.note,
        createdAt: proof.createdAt.toISOString(),
      })),
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.get('/orders/:number/delivery-proofs/:proofId', async (req, res, next) => {
  try {
    const order = await prisma.order.findUnique({
      where: { number: req.params.number },
      select: { id: true, storeId: true },
    })
    if (!order) throw new HttpError(404, 'Order not found')
    await assertStoreAccess(req.user!, order.storeId)
    const proof = await prisma.deliveryProof.findFirst({
      where: { id: req.params.proofId, orderId: order.id },
    })
    if (!proof) throw new HttpError(404, 'Proof not found')
    const fullPath = await resolveProofFile(proof.storageKey)
    res.setHeader('Cache-Control', 'private, no-store')
    res.type(proof.mimeType)
    res.sendFile(fullPath)
  } catch (error) {
    next(error)
  }
})

adminRouter.get('/prescriptions/:number/image', async (req, res, next) => {
  try {
    const item = await prisma.prescription.findUnique({
      where: { number: req.params.number },
      select: { number: true, imageUrl: true, storeId: true },
    })
    if (!item?.imageUrl) throw new HttpError(404, 'Prescription image not found')
    await assertStoreAccess(req.user!, item.storeId)
    const absolute = resolveUploadPath(item.imageUrl, path.resolve('uploads/prescriptions'))
    sendPrivateFile(res, absolute, `${item.number}.jpg`)
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/prescriptions/:number/decision', async (req, res, next) => {
  try {
    const body = z.object({
      status: z.enum([
        'pending',
        'needs_clearer_photo',
        'approved',
        'dispensed',
        'rejected',
      ]),
      notes: z.string().max(500).optional(),
      verifiedItems: z.array(
        z.object({
          productId: z.string().optional(),
          name: z.string().min(1),
          strength: z.string().optional(),
          quantity: z.string().optional(),
          approvedQty: z.number().int().positive().optional(),
          packSize: z.string().optional(),
          unitLabel: z.string().optional(),
          sku: z.string().optional(),
        }),
      ).optional(),
    }).parse(req.body)

    const prescription = await prisma.prescription.findUnique({
      where: { number: req.params.number },
    })

    if (!prescription) throw new HttpError(404, 'Prescription not found')

    const access = await assertStoreAccess(req.user!, prescription.storeId, {
      roles: ['OWNER', 'STORE_MANAGER', 'PHARMACIST'],
    })

    if (!canReviewPrescriptions(access.deskRole) && req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Your role cannot review prescriptions')
    }

    if ((body.status === 'rejected' || body.status === 'needs_clearer_photo') && !body.notes?.trim()) {
      throw new HttpError(400, 'Add a short reason so the patient knows what to do next')
    }
    if (
      prescription.status === 'rejected' ||
      prescription.status === 'dispensed'
    ) {
      throw new HttpError(400, 'This prescription is already closed')
    }

    if (body.status === 'dispensed' && prescription.status !== 'approved') {
      throw new HttpError(400, 'Approve the prescription before dispensing')
    }

    if (body.status === 'approved' && !body.verifiedItems?.length) {
      throw new HttpError(
        400,
        'Select verified medicines from the store catalog before approving',
      )
    }

    const reviewedAt = new Date()
    const enrichedItems = []

    for (const item of body.verifiedItems ?? []) {
      if (!item.productId && !item.sku) {
        throw new HttpError(
          400,
          'Verified medicines must come from the store catalog',
        )
      }

      const product = item.productId
        ? await prisma.product.findFirst({
            where: {
              id: item.productId,
              storeId: prescription.storeId,
            },
          })
        : await prisma.product.findFirst({
            where: {
              storeId: prescription.storeId,
              sku: item.sku,
            },
          })

      if (!product) {
        throw new HttpError(
          400,
          `${item.name} is not in this store catalog`,
        )
      }

      enrichedItems.push({
        productId: product.id,
        sku: product.sku,
        name: product.name,
        strength: product.strength || item.strength || '',
        packSize: product.unitLabel,
        unitLabel: product.unitLabel,
        quantity: item.quantity || String(item.approvedQty ?? 1),
        approvedQty: item.approvedQty ?? (Number(item.quantity) || 1),
        reviewer: req.user!.name,
        reviewedAt: reviewedAt.toISOString(),
      })
    }

    const updated = await prisma.prescription.update({
      where: { id: prescription.id },
      data: {
        status: body.status,
        ...(body.notes != null ? { notes: body.notes } : {}),
        ...(enrichedItems.length
          ? {
              verifiedItems: enrichedItems,
              medicineName: enrichedItems.map((item) => item.name).join(', '),
            }
          : {}),
        reviewerId: req.user!.id,
        reviewedAt,
        imageReadable: body.status === 'needs_clearer_photo'
          ? false
          : prescription.imageReadable,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: prescription.storeId,
      action: 'prescription.review',
      detail: `${updated.number} ÃƒÆ’Ã‚Â¢ÃƒÂ¢Ã¢â€šÂ¬Ã‚Â ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ ${body.status}`,
      meta: { verifiedCount: enrichedItems.length },
    })

    const titles: Record<string, string> = {
      needs_clearer_photo: 'Clearer photo needed',
      approved: 'Prescription verified',
      rejected: 'Prescription rejected',
      dispensed: 'Prescription dispensed',
      pending: 'Prescription pending review',
    }

    await notifyCustomer({
      customerId: prescription.customerId,
      type: 'prescription',
      title: titles[body.status] || 'Prescription update',
      body: body.notes?.trim() ||
        `${updated.number} is now ${body.status.replaceAll('_', ' ')}.`,
      data: {
        prescriptionNumber: updated.number,
        status: updated.status,
        verifiedItems: enrichedItems,
      },
    })

    res.status(204).end()
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.post('/pharmacies', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only the main Hera admin can add stores')
    }

    const body = z.object({
      code: z.string()
        .trim()
        .min(2)
        .max(12)
        .regex(/^[A-Za-z0-9_-]+$/, 'Store code must be letters, numbers, - or _'),
        name: z.string().trim().min(1).max(120),
      address: z.string().trim().min(5).max(240),
        openUntil: z.string().trim().min(1).max(40).default('9:00 PM'),
      phone: z.union([
        z.literal(''),
        z.string().trim().regex(
          /^[+()\d\s-]{7,40}$/,
          'Enter a valid phone number',
        ),
      ]).optional(),
        pharmacist: z.string().trim().max(80).optional(),
      pharmacistUserId: z.string().optional(),
      managerUserId: z.string().optional(),
      status: z.enum(['draft', 'active']).optional(),
        isOpen: z.boolean().optional(),
      acceptingOrders: z.boolean().optional(),
      weeklyHours: z.record(z.any()).optional(),
      mapLat: z.number().optional(),
      mapLng: z.number().optional(),
      city: z.string().trim().max(80).optional(),
      country: z.string().trim().max(80).optional(),
      deliveryCities: z.array(z.string().trim().min(1).max(80)).max(80).optional(),
      maxDeliveryDistanceKm: z.number().positive().max(3000).nullable().optional(),
        standardDelivery: z.number().min(0).optional(),
        expressDelivery: z.number().min(0).optional(),
    }).parse(req.body)

    const code = body.code.toUpperCase()

    const exists = await prisma.store.findUnique({
      where: { code },
    })

    if (exists) {
      throw new HttpError(400, `Store code ${code} is already in use`)
    }

    if (body.mapLat != null || body.mapLng != null) {
      if (
        body.mapLat == null ||
        body.mapLng == null ||
        !isPakistanCoordinate(body.mapLat, body.mapLng)
      ) {
        throw new HttpError(
          400,
          'Map pin must be inside Pakistan (lat 23.6â€“37.2, lng 60.85â€“77.15), or omitted',
        )
      }
    }

    if (body.country != null) {
      const country = body.country.trim().toLowerCase()
      if (country && country !== 'pakistan' && country !== 'pk') {
        throw new HttpError(400, 'Hera stores must use country Pakistan')
      }
    }

    const status = body.status ?? 'draft'

    const deliveryFees = [
      { type: 'standard', label: 'Standard', fee: 100, eta: 30 },
      { type: 'express', label: 'Express', fee: 150, eta: 20 },
      { type: 'pickup', label: 'Pickup', fee: 0, eta: 20 },
    ]

    const deliveryChargeRules = [
      ...[
        { min: 0, max: 3, standard: 100, express: 150 },
        { min: 3, max: 5, standard: 150, express: 200 },
        { min: 5, max: 10, standard: 200, express: 250 },
        { min: 10, max: 15, standard: 250, express: 300 },
        { min: 15, max: 30.01, standard: 300, express: 350 },
      ].flatMap((tier) => [
        {
          type: 'standard',
          label: `Standard delivery (${tier.min}-${tier.max} km)`,
          amount: tier.standard,
          minDistanceKm: tier.min,
          maxDistanceKm: tier.max,
        },
        {
          type: 'express',
          label: `Express delivery (${tier.min}-${tier.max} km)`,
          amount: tier.express,
          minDistanceKm: tier.min,
          maxDistanceKm: tier.max,
        },
      ]),
      {
        type: 'pickup',
        label: 'Store pickup',
        amount: 0,
        minDistanceKm: null,
        maxDistanceKm: null,
      },
    ]


    const storeId = await prisma.$transaction(async (tx) => {
      const store = await tx.store.create({
      data: {
          code,
        name: body.name,
        address: body.address,
        city: body.city ?? '',
        country: body.country?.trim() || 'Pakistan',
        deliveryCities: body.deliveryCities ?? [],
        openUntil: body.openUntil,
        phone: body.phone ?? '',
        pharmacist: body.pharmacist ?? '',
          pharmacistUserId: body.pharmacistUserId ?? null,
          managerUserId: body.managerUserId ?? null,
          status,
          isOpen: status === 'active' ? (body.isOpen ?? true) : false,
          acceptingOrders: status === 'active'
            ? (body.acceptingOrders ?? true)
            : false,
          weeklyHours: body.weeklyHours ?? {},
          mapLat: body.mapLat,
          mapLng: body.mapLng,
          maxDeliveryDistanceKm: body.maxDeliveryDistanceKm ?? 30,
        },
      })

      await tx.storeAssignment.create({
        data: {
          userId: req.user!.id,
          storeId: store.id,
          deskRole: 'OWNER',
          canChangePrice: true,
          canRefund: true,
        },
      })

      await tx.chargeRule.createMany({
        data: deliveryChargeRules.map((item) => ({
          storeId: store.id,
          kind: 'DELIVERY' as const,
          label: item.label,
          mode: 'FIXED' as const,
          amount: dec(item.amount),
          deliveryType: item.type,
          minDistanceKm: item.minDistanceKm,
          maxDistanceKm: item.maxDistanceKm,
          active: true,
        })),
      })

      await tx.storeDeliveryOption.createMany({
        data: deliveryFees.map((item) => ({
          storeId: store.id,
          type: item.type,
          label: item.label,
          available: true,
          fee: dec(item.fee),
          etaMinutes: item.eta,
          // Empty until Admin configures served cities/areas â€” never imply nationwide.
          deliveryArea: '',
        })),
      })

      await tx.auditLog.create({
        data: {
          actorId: req.user!.id,
          storeId: store.id,
          action: 'store.create',
          detail: `Created ${store.code} as ${status}`,
        },
      })

      return store.id
    })

    const saved = await prisma.store.findUnique({
      where: { id: storeId },
    })

    if (!saved) {
      throw new HttpError(500, 'Store was not saved. Try again.')
    }

    res.status(201).json({
      id: saved.id,
      code: saved.code,
      name: saved.name,
      status: saved.status,
      createdAt: saved.createdAt.toISOString(),
    })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.delete('/pharmacies/:id', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only the main Hera admin can archive stores')
    }

    const store = await prisma.store.findUnique({
      where: { id: req.params.id },
    })

    if (!store) throw new HttpError(404, 'Store not found')

    await prisma.store.update({
      where: { id: store.id },
      data: {
        status: 'archived',
        isOpen: false,
        acceptingOrders: false,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: store.id,
      action: 'store.archive',
      detail: `Archived ${store.code}`,
    })

    await notifyCustomersWithOpenOrders({
      storeId: store.id,
      type: 'store',
      title: 'Pharmacy update',
      body: `${store.name} is no longer accepting orders. Open Hera if you have an active order with this pharmacy.`,
      data: { kind: 'store_archived', storeId: store.id, dedupeKey: `store_archived:${store.id}` },
    })

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/pharmacies/:id/open', async (req, res, next) => {
  try {
    const isOpen = z.object({
      isOpen: z.boolean(),
    }).parse(req.body).isOpen

    await assertStoreAccess(req.user!, req.params.id, {
      roles: ['OWNER', 'STORE_MANAGER'],
    })

    await prisma.store.update({
      where: { id: req.params.id },
      data: isOpen
        ? { isOpen: true, acceptingOrders: true }
        : { isOpen: false, acceptingOrders: false },
    })

    const store = await prisma.store.findUnique({
      where: { id: req.params.id },
      select: { id: true, name: true },
    })
    if (store) {
      await notifyCustomersWithOpenOrders({
        storeId: store.id,
        type: 'store',
        title: isOpen ? 'Pharmacy reopened' : 'Pharmacy paused',
        body: isOpen
          ? `${store.name} is accepting orders again.`
          : `${store.name} paused new orders. Open Hera if you have an active order with this pharmacy.`,
        data: {
          kind: isOpen ? 'store_opened' : 'store_paused',
          storeId: store.id,
          dedupeKey: `store_open:${store.id}:${isOpen ? '1' : '0'}`,
        },
      })
    }

    res.status(204).end()
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.patch('/pharmacies/:id', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') {
      await assertStoreAccess(req.user!, req.params.id, {
        roles: ['OWNER', 'STORE_MANAGER'],
      })
    }

    const body = z.object({
      name: z.string().trim().min(1).max(120).optional(),
      address: z.string().trim().min(5).max(240).optional(),
      openUntil: z.string().trim().min(1).max(40).optional(),
      phone: z
        .union([
          z.literal(''),
          z.string().trim().regex(
            /^[+()\d\s-]{7,40}$/,
            'Enter a valid phone number',
          ),
        ])
        .optional(),
      pharmacist: z.string().trim().max(80).optional(),
      pharmacistUserId: z.string().nullable().optional(),
      managerUserId: z.string().nullable().optional(),
      isOpen: z.boolean().optional(),
      acceptingOrders: z.boolean().optional(),
      status: z.enum(['draft', 'active', 'paused', 'archived']).optional(),
      weeklyHours: z.record(z.any()).optional(),
      closedDays: z.array(z.string()).optional(),
      holidayHours: z.array(z.any()).optional(),
      mapLat: z.number().nullable().optional(),
      mapLng: z.number().nullable().optional(),
      city: z.string().trim().max(80).optional(),
      country: z.string().trim().max(80).optional(),
      maxDeliveryDistanceKm: z.number().positive().max(3000).nullable().optional(),
      deliveryCities: z.array(z.string().trim().min(1).max(80)).max(80).optional(),
      deliveryOptions: z
        .array(
          z.object({
            id: z.string().min(1),
            label: z.string().trim().min(1).max(80).optional(),
            available: z.boolean().optional(),
            fee: z.number().min(0).max(100000).optional(),
            etaMinutes: z.number().int().min(1).max(7 * 24 * 60).optional(),
            deliveryArea: z.string().trim().max(240).optional(),
          }),
        )
        .max(20)
        .optional(),
      lowStockThreshold: z.number().int().min(0).optional(),
    }).parse(req.body)

    if (
      body.status === 'active' ||
      body.status === 'draft' ||
      body.status === 'archived'
    ) {
      if (req.user!.role !== 'ADMIN') {
        const access = await assertStoreAccess(req.user!, req.params.id, {
          roles: ['OWNER'],
        })

        if (access.deskRole !== 'OWNER') {
          throw new HttpError(
            403,
            'Only the main owner can publish or archive stores',
          )
        }
      }
    }

    const existing = await prisma.store.findUnique({
      where: { id: req.params.id },
      select: {
        id: true,
        mapLat: true,
        mapLng: true,
        city: true,
        country: true,
        phone: true,
        address: true,
        name: true,
        deliveryCities: true,
      },
    })
    if (!existing) {
      throw new HttpError(404, 'Store not found')
    }

    // Merge with current coords so a one-sided patch cannot wipe the other value.
    const resolvedLat =
      body.mapLat !== undefined ? body.mapLat : existing.mapLat
    const resolvedLng =
      body.mapLng !== undefined ? body.mapLng : existing.mapLng
    if (body.mapLat !== undefined || body.mapLng !== undefined) {
      const hasLat = resolvedLat != null
      const hasLng = resolvedLng != null
      if (hasLat !== hasLng) {
        throw new HttpError(
          400,
          'Map latitude and longitude must be provided together, or both cleared',
        )
      }
      if (
        hasLat &&
        hasLng &&
        !isPakistanCoordinate(resolvedLat, resolvedLng)
      ) {
        throw new HttpError(
          400,
          'Map pin must be inside Pakistan (lat 23.6â€“37.2, lng 60.85â€“77.15), or cleared',
        )
      }
    }

    if (body.country != null) {
      const country = body.country.trim().toLowerCase()
      if (country && country !== 'pakistan' && country !== 'pk') {
        throw new HttpError(400, 'Hera stores must use country Pakistan')
      }
    }

    const updated = await prisma.store.update({
      where: { id: req.params.id },
      data: {
        ...(body.name != null ? { name: body.name } : {}),
        ...(body.address != null ? { address: body.address } : {}),
        ...(body.openUntil != null ? { openUntil: body.openUntil } : {}),
        ...(body.phone != null ? { phone: body.phone } : {}),
        ...(body.pharmacist != null ? { pharmacist: body.pharmacist } : {}),
        ...(body.pharmacistUserId !== undefined
          ? { pharmacistUserId: body.pharmacistUserId }
          : {}),
        ...(body.managerUserId !== undefined
          ? { managerUserId: body.managerUserId }
          : {}),
        ...(body.isOpen != null ? { isOpen: body.isOpen } : {}),
        ...(body.acceptingOrders != null
          ? { acceptingOrders: body.acceptingOrders }
          : {}),
        ...(body.status != null
          ? {
              status: body.status,
              ...(body.status === 'active'
                ? {
                    isOpen: true,
                    acceptingOrders: body.acceptingOrders ?? true,
                  }
                : {}),
              ...(body.status === 'paused'
                ? { acceptingOrders: false }
                : {}),
              ...(body.status === 'archived'
                ? { isOpen: false, acceptingOrders: false }
                : {}),
              ...(body.status === 'draft'
                ? { isOpen: false, acceptingOrders: false }
                : {}),
            }
          : {}),
        ...(body.isOpen === false && body.status == null
          ? { isOpen: false, acceptingOrders: false }
          : {}),
        ...(body.weeklyHours != null
          ? { weeklyHours: body.weeklyHours }
          : {}),
        ...(body.closedDays != null
          ? { closedDays: body.closedDays }
          : {}),
        ...(body.holidayHours != null
          ? { holidayHours: body.holidayHours }
          : {}),
        // Only write coords when the client explicitly sent them.
        ...(body.mapLat !== undefined ? { mapLat: body.mapLat } : {}),
        ...(body.mapLng !== undefined ? { mapLng: body.mapLng } : {}),
        ...(body.city !== undefined ? { city: body.city } : {}),
        ...(body.country !== undefined ? { country: body.country } : {}),
        ...(body.maxDeliveryDistanceKm !== undefined
          ? { maxDeliveryDistanceKm: body.maxDeliveryDistanceKm }
          : {}),
        ...(body.deliveryCities !== undefined
          ? { deliveryCities: body.deliveryCities }
          : {}),
        ...(body.lowStockThreshold != null
          ? { lowStockThreshold: body.lowStockThreshold }
          : {}),
      },
    })

    if (body.deliveryOptions?.length) {
      for (const option of body.deliveryOptions) {
        const existing = await prisma.storeDeliveryOption.findFirst({
          where: { id: option.id, storeId: req.params.id },
          select: { id: true },
        })
        if (!existing) {
          throw new HttpError(400, `Delivery option ${option.id} was not found for this store`)
        }
        await prisma.storeDeliveryOption.update({
          where: { id: option.id },
          data: {
            ...(option.label != null ? { label: option.label } : {}),
            ...(option.available != null ? { available: option.available } : {}),
            ...(option.fee != null ? { fee: dec(option.fee) } : {}),
            ...(option.etaMinutes != null ? { etaMinutes: option.etaMinutes } : {}),
            ...(option.deliveryArea !== undefined
              ? { deliveryArea: option.deliveryArea }
              : {}),
          },
        })
      }
    }

    if (body.pharmacistUserId) {
      const pharmacist = await prisma.user.findUnique({
        where: { id: body.pharmacistUserId },
      })

      if (pharmacist) {
        await prisma.store.update({
          where: { id: updated.id },
          data: { pharmacist: pharmacist.name },
        })
      }
    }

    await writeAudit({
      actorId: req.user!.id,
      storeId: updated.id,
      action: 'store.update',
      detail: `Updated ${updated.code}`,
      meta: {
        status: body.status ?? null,
        acceptingOrders: body.acceptingOrders ?? null,
        pharmacistUserId: body.pharmacistUserId ?? null,
        managerUserId: body.managerUserId ?? null,
      },
    })

    const hoursChanged =
      body.isOpen != null ||
      body.acceptingOrders != null ||
      body.status != null ||
      body.openUntil != null
    if (hoursChanged) {
      const paused = updated.isOpen === false || updated.acceptingOrders === false
      await notifyCustomersWithOpenOrders({
        storeId: updated.id,
        type: 'store',
        title: paused ? 'Pharmacy hours update' : 'Pharmacy update',
        body: paused
          ? `${updated.name} is not accepting orders right now. Open Hera if you have an active order.`
          : `${updated.name} updated its pharmacy hours or availability.`,
        data: {
          kind: 'store_update',
          storeId: updated.id,
          dedupeKey: `store_update:${updated.id}:${paused ? 'paused' : 'open'}`,
        },
      })
    }

    res.status(204).end()
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.get('/customers/:id/activities', async (req, res, next) => {
  try {
    const customer = await prisma.user.findFirst({
      where: {
        id: req.params.id,
        role: 'CUSTOMER',
      },
      select: { id: true },
    })

    if (!customer) {
      throw new HttpError(404, 'Customer not found')
    }
    if (req.user!.role !== 'ADMIN') {
      const allowed = await accessibleStoreIds(req.user!)
      const hasStoreRelation =
        allowed && allowed.length > 0
          ? await prisma.user.count({
              where: {
                id: customer.id,
                OR: [
                  { orders: { some: { storeId: { in: allowed } } } },
                  { creditAccounts: { some: { storeId: { in: allowed } } } },
                ],
              },
            })
          : 0
      if (!hasStoreRelation) {
        throw new HttpError(403, 'You cannot view customers outside your pharmacy branch')
      }
    }

    const activities = await prisma.auditLog.findMany({
      where: {
        actorId: customer.id,
        action: { startsWith: 'customer.' },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        action: true,
        detail: true,
        createdAt: true,
        storeId: true,
        meta: true,
        store: {
          select: {
            id: true,
            code: true,
            name: true,
            city: true,
          },
        },
      },
    })

    res.json({ activities })
  } catch (error) {
    next(error)
  }
})
adminRouter.patch('/customers/:id', async (req, res, next) => {
  try {
    const body = z.object({
      name: z.string().trim().min(1).max(100).optional(),
      email: z.string().trim().email().max(160).optional(),
      phone: z.string().trim().max(40).optional(),
      city: z.string().trim().max(80).optional(),
      dateOfBirth: z.string().trim().max(30).optional(),
      gender: z.string().trim().max(30).optional(),
      allergies: z.string().trim().max(300).optional(),
    }).parse(req.body)

    const existing = await prisma.user.findUnique({ where: { id: req.params.id } })
    if (!existing || existing.role !== 'CUSTOMER') {
      throw new HttpError(404, 'Customer not found')
    }
    if (req.user!.role !== 'ADMIN') {
      const allowed = await accessibleStoreIds(req.user!)
      const hasStoreRelation =
        allowed && allowed.length > 0
          ? await prisma.user.count({
              where: {
                id: existing.id,
                OR: [
                  { orders: { some: { storeId: { in: allowed } } } },
                  { creditAccounts: { some: { storeId: { in: allowed } } } },
                ],
              },
            })
          : 0
      if (!hasStoreRelation) {
        throw new HttpError(403, 'You cannot modify customers outside your pharmacy branch')
      }
    }

    const nextEmail = body.email ? body.email.toLowerCase() : existing.email
    if (nextEmail !== existing.email) {
      const taken = await prisma.user.findUnique({ where: { email: nextEmail } })
      if (taken && taken.id !== existing.id) {
        throw new HttpError(409, 'That email address is already in use')
      }
    }

    const updated = await prisma.user.update({
      where: { id: existing.id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.email !== undefined ? { email: nextEmail } : {}),
        ...(body.phone !== undefined ? { phone: body.phone } : {}),
        ...(body.city !== undefined ? { city: body.city } : {}),
        ...(body.dateOfBirth !== undefined ? { dateOfBirth: body.dateOfBirth } : {}),
        ...(body.gender !== undefined ? { gender: body.gender } : {}),
        ...(body.allergies !== undefined ? { allergies: body.allergies } : {}),
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'customer.update',
      detail: `Updated customer ${updated.name}`,
    })

    res.json({
      id: updated.id,
      name: updated.name,
      email: updated.email,
      phone: updated.phone,
      city: updated.city,
      dateOfBirth: updated.dateOfBirth,
      gender: updated.gender,
      allergies: updated.allergies,
    })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.get('/audit-log', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') throw new HttpError(403, 'Audit log is owner-only')
    const storeId = String(req.query.storeId ?? '')
    if (storeId) await assertStoreAccess(req.user!, storeId)
    // Optional filters: ?action=product (matches product.price, product.update ...), ?q=, ?page=, ?from=, ?to=, ?limit=
    const action = String(req.query.action ?? '').trim()
    const q = String(req.query.q ?? '').trim()
    const from = req.query.from ? new Date(String(req.query.from)) : undefined
    const to = req.query.to ? new Date(String(req.query.to)) : undefined
    if ((from && Number.isNaN(from.getTime())) || (to && Number.isNaN(to.getTime()))) {
      throw new HttpError(400, 'Date is not valid')
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200)
    const page = Math.max(1, Math.floor(Number(req.query.page) || 1))
    const allowed = await accessibleStoreIds(req.user!)
    const where = {
      ...(storeId ? { storeId } : allowed ? { storeId: { in: allowed } } : {}),
      ...(action ? { action: { startsWith: action } } : {}),
      ...(q
        ? {
            OR: [
              { action: { contains: q, mode: 'insensitive' as const } },
              { detail: { contains: q, mode: 'insensitive' as const } },
              { actor: { name: { contains: q, mode: 'insensitive' as const } } },
              { store: { name: { contains: q, mode: 'insensitive' as const } } },
              { store: { code: { contains: q, mode: 'insensitive' as const } } },
            ],
          }
        : {}),
      ...(from || to ? { createdAt: { gte: from, lte: to } } : {}),
    }
    const [total, items] = await Promise.all([
      prisma.auditLog.count({ where }),
      prisma.auditLog.findMany({
        where,
        include: { actor: true, store: true },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ])
    res.json({
      total,
      page,
      limit,
      items: items.map((item) => ({
        id: item.id,
        action: item.action,
        detail: item.detail,
        actor: item.actor?.name ?? 'System',
        storeCode: item.store?.code ?? '',
        storeName: item.store?.name ?? '',
        createdAt: item.createdAt.toISOString(),
        meta: item.meta,
      })),
    })
  } catch (error) {
    next(error)
  }
})

/* Admin-managed customer reminders */
adminRouter.post('/reminders', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an administrator can create customer reminders')
    }

    const body = z.object({
      customerId: z.string().trim().min(1),
      medicine: z.string().trim().min(1).max(120),
      time: z.string().trim().min(1).max(40),
      frequency: z.string().trim().min(1).max(80),
    }).parse(req.body)

    const customer = await prisma.user.findFirst({
      where: { id: body.customerId, role: 'CUSTOMER' },
      select: { id: true, name: true },
    })

    if (!customer) {
      throw new HttpError(404, 'Selected customer was not found')
    }

    const reminder = await prisma.reminder.create({
      data: {
        customerId: customer.id,
        customerName: customer.name,
        medicine: body.medicine,
        time: body.time,
        frequency: body.frequency,
        enabled: true,
      },
    })

    await notifyCustomer({
      customerId: customer.id,
      type: 'refill',
      title: 'New medicine reminder',
      body: `A reminder for ${reminder.medicine} has been added to your Hera account.`,
      data: { reminderId: reminder.id },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'customer.reminder_created',
      detail: `Created a ${reminder.medicine} reminder for ${customer.name}`,
      meta: { customerId: customer.id, reminderId: reminder.id },
    })

    res.status(201).json({ reminder })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.post('/reminders/:id/toggle', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an administrator can manage customer reminders')
    }

    const existing = await prisma.reminder.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) {
      throw new HttpError(404, 'Reminder not found')
    }

    const updated = await prisma.reminder.update({
      where: { id: existing.id },
      data: {
        enabled: !existing.enabled,
        snoozedUntil: null,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'customer.reminder_updated',
      detail: `${updated.enabled ? 'Enabled' : 'Disabled'} reminder ${updated.medicine}`,
      meta: { reminderId: updated.id, customerId: updated.customerId },
    })

    res.json({ id: updated.id, enabled: updated.enabled })
  } catch (error) {
    next(error)
  }
})

adminRouter.delete('/reminders/:id', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an administrator can delete customer reminders')
    }

    const existing = await prisma.reminder.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) {
      throw new HttpError(404, 'Reminder not found')
    }

    await prisma.reminder.delete({
      where: { id: existing.id },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'customer.reminder_deleted',
      detail: `Deleted reminder ${existing.medicine} for ${existing.customerName}`,
      meta: { reminderId: existing.id, customerId: existing.customerId },
    })

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

/* Admin mobile app configuration */
adminRouter.get('/mobile-config', async (req, res, next) => {
  try {
    assertSuperAdmin(req.user!, 'Only Super Admin can view mobile app content')
    const setting = await prisma.setting.findUnique({ where: { id: 'default' } })
    const promos = await prisma.promoCode.findMany({ orderBy: { code: 'asc' } })
    res.json({
      config: normalizeMobileConfig(setting?.mobileConfig, setting?.currency),
      promos: promos.map((promo) => ({
        id: promo.id,
        code: promo.code,
        label: promo.label,
        discount: money(promo.discount),
        active: promo.active,
      })),
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.put('/mobile-config', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an administrator can update mobile app content')
    }

    const body = z.object({ config: z.unknown() }).parse(req.body)

    if (!body.config || typeof body.config !== 'object' || Array.isArray(body.config)) {
      throw new HttpError(400, 'A valid mobile configuration object is required')
    }

    const existing = await prisma.setting.findUnique({
      where: { id: 'default' },
      select: { mobileConfig: true, currency: true },
    })

    const currentConfig = normalizeMobileConfig(existing?.mobileConfig, existing?.currency)
    const incoming = body.config as Record<string, unknown>
    // Currency is owned only by PUT /admin/currency â€” never overwrite it from Mobile App saves.
    const systemCurrency = normalizeCurrencyCode(existing?.currency)

    const incomingTracking =
      incoming.tracking && typeof incoming.tracking === 'object' && !Array.isArray(incoming.tracking)
        ? incoming.tracking as Record<string, unknown>
        : {}

    const mergedConfig = normalizeMobileConfig(
      {
        ...currentConfig,
        ...incoming,
        tracking: {
          ...currentConfig.tracking,
          ...incomingTracking,
        },
      },
      systemCurrency,
    )

    // Keep currency in Setting.currency (single source of truth); strip from stored JSON blob.
    const mobileConfigJson: Record<string, unknown> = { ...mergedConfig }
    delete mobileConfigJson.currency
    delete mobileConfigJson.currencyCode
    delete mobileConfigJson.currencyConfig

    const setting = await prisma.setting.upsert({
      where: { id: 'default' },
      update: {
        mobileConfig: mobileConfigJson as Prisma.InputJsonValue,
      },
      create: {
        id: 'default',
        mobileConfig: mobileConfigJson as Prisma.InputJsonValue,
        currency: systemCurrency,
      },
      select: { mobileConfig: true, currency: true },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'mobile.config_updated',
      detail: 'Updated mobile application content',
    })

    res.json({ config: normalizeMobileConfig(setting.mobileConfig, setting.currency) })
  } catch (error) {
    next(zodFail(error))
  }
})

/* Admin promo code management: discount is a fixed monetary amount */
adminRouter.post('/promos', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an administrator can create promo codes')
    }

    const body = z.object({
      code: z.string().trim().min(1).max(40),
      label: z.string().trim().min(1).max(120),
      discount: z.number().finite().nonnegative(),
    }).parse(req.body)

    const code = body.code.toUpperCase()

    const existing = await prisma.promoCode.findUnique({
      where: { code },
      select: { id: true },
    })

    if (existing) {
      throw new HttpError(409, 'This promo code already exists')
    }

    const promo = await prisma.promoCode.create({
      data: {
        code,
        label: body.label,
        discount: dec(body.discount),
        active: true,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'promo.created',
      detail: `Created promo code ${promo.code}`,
      meta: { promoId: promo.id, discount: body.discount },
    })

    res.status(201).json({
      promo: {
        id: promo.id,
        code: promo.code,
        label: promo.label,
        discount: money(promo.discount),
        active: promo.active,
      },
    })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.patch('/promos/:id', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an administrator can update promo codes')
    }

    const body = z.object({
      label: z.string().trim().min(1).max(120).optional(),
      discount: z.number().min(0).optional(),
      active: z.boolean().optional(),
    }).parse(req.body)

    if (body.label == null && body.discount == null && body.active == null) {
      throw new HttpError(400, 'Provide a label, discount, or active flag to update')
    }

    const existing = await prisma.promoCode.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) {
      throw new HttpError(404, 'Promo code not found')
    }

    const promo = await prisma.promoCode.update({
      where: { id: existing.id },
      data: {
        ...(body.label != null ? { label: body.label } : {}),
        ...(body.discount != null ? { discount: dec(body.discount) } : {}),
        ...(body.active != null ? { active: body.active } : {}),
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'promo.updated',
      detail: `Updated promo code ${promo.code}`,
      meta: {
        promoId: promo.id,
        label: promo.label,
        discount: money(promo.discount),
        active: promo.active,
      },
    })

    res.json({
      id: promo.id,
      code: promo.code,
      label: promo.label,
      discount: money(promo.discount),
      active: promo.active,
    })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.delete('/promos/:id', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an administrator can delete promo codes')
    }

    const existing = await prisma.promoCode.findUnique({
      where: { id: req.params.id },
    })

    if (!existing) {
      throw new HttpError(404, 'Promo code not found')
    }

    await prisma.promoCode.delete({
      where: { id: existing.id },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'promo.deleted',
      detail: `Deleted promo code ${existing.code}`,
      meta: { promoId: existing.id },
    })

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/campaigns/:id/toggle', async (req, res, next) => {
  try {
    const campaign = await prisma.campaign.findUnique({ where: { id: req.params.id } })
    if (!campaign) throw new HttpError(404, 'Campaign not found')
    await prisma.campaign.update({ where: { id: campaign.id }, data: { active: !campaign.active } })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/care/redeem', async (req, res, next) => {
  try {
    const points = z.object({ points: z.number().int().positive() }).parse(req.body).points
    const setting = await prisma.setting.findUnique({ where: { id: 'default' } })
    if (!setting || points > setting.carePoints) throw new HttpError(400, 'Not enough care points')
    await prisma.setting.update({
      where: { id: 'default' },
      data: { carePoints: { decrement: points }, rewardValue: Math.max(0, setting.rewardValue - 25) },
    })
    await prisma.careEvent.create({ data: { title: 'Redeemed - refill reminder batch', dateLabel: 'Today', points: -points } })
    res.status(204).end()
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.post('/messages/:threadId', async (req, res, next) => {
  try {
    const text = z.object({ text: z.string().trim().min(1).max(1000) }).parse(req.body).text
    const thread = await prisma.messageThread.findUnique({ where: { id: req.params.threadId } })
    if (!thread) throw new HttpError(404, 'Conversation not found')
    await prisma.message.create({
      data: {
        threadId: thread.id,
        from: 'staff',
        text,
        at: new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }),
      },
    })
    await prisma.messageThread.update({ where: { id: thread.id }, data: { unread: 0 } })
    res.status(204).end()
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.post('/notices/read', async (_req, res) => {
  await prisma.notice.updateMany({ data: { read: true } })
  res.status(204).end()
})

adminRouter.get('/currency', async (_req, res, next) => {
  try {
    const currency = await getActiveCurrencyConfig()
    res.json({ currency })
  } catch (error) {
    next(error)
  }
})

adminRouter.put('/currency', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an administrator can change the system currency')
    }
    const body = z
      .object({
        currency: z.string().trim().min(1),
      })
      .parse(req.body)
    const currency = await setActiveCurrencyCode(body.currency)
    await writeAudit({
      actorId: req.user!.id,
      action: 'settings.currency_updated',
      detail: `System currency set to ${currency.code} (${currency.symbol})`,
    }).catch(() => undefined)
    res.json({
      currency,
      note:
        'Currency switching updates display formatting system-wide. Stored order and payment amounts are not converted.',
    })
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.post('/settings', async (req, res, next) => {
  try {
    assertSuperAdmin(req.user!, 'Only Super Admin can update global settings')
    const patch = z.object({
      storeName: z.string().trim().min(1).max(80).optional(),
      alertEmail: z.boolean().optional(),
      lowStockThreshold: z.number().int().min(0).optional(),
      autoApproveRefills: z.boolean().optional(),
      showOutOfStock: z.boolean().optional(),
      currency: z.string().trim().min(1).optional(),
    }).parse(req.body)

    if (patch.currency !== undefined && req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Only an administrator can change the system currency')
    }

    const { currency: currencyRaw, ...rest } = patch
    const data = {
      ...rest,
      ...(currencyRaw ? { currency: normalizeCurrencyCode(currencyRaw) } : {}),
    }
    await prisma.setting.upsert({
      where: { id: 'default' },
      update: data,
      create: { id: 'default', ...data },
    })
    if (currencyRaw) invalidateCurrencyCache()
    res.status(204).end()
  } catch (error) {
    next(zodFail(error))
  }
})

adminRouter.get('/smtp/status', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') throw new HttpError(403, 'Only a pharmacy lead can inspect SMTP')
    const { readSmtpConfig, isSmtpMockMode, smtpConfigured } = await import('../services/mail.js')
    const config = readSmtpConfig()
    res.json({
      configured: smtpConfigured(),
      mock: isSmtpMockMode(),
      host: config?.host ?? process.env.SMTP_HOST ?? null,
      port: config?.port ?? Number(process.env.SMTP_PORT || 587),
      user: config?.user ?? null,
      from: config?.from ?? null,
      // Never return SMTP_PASS.
    })
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/smtp/verify', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') throw new HttpError(403, 'Only a pharmacy lead can verify SMTP')
    const { verifySmtpConnection } = await import('../services/mail.js')
    const result = await verifySmtpConnection()
    res.json(result)
  } catch (error) {
    next(error)
  }
})

adminRouter.post('/smtp/test-email', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') throw new HttpError(403, 'Only a pharmacy lead can send SMTP tests')
    const body = z.object({ to: z.string().email() }).parse(req.body)
    const { sendAdminTestEmail } = await import('../services/mail.js')
    const result = await sendAdminTestEmail(body.to)
    await writeAudit({
      actorId: req.user!.id,
      action: 'smtp.test_email',
      detail: `SMTP test email queued for ${body.to}`,
    }).catch(() => undefined)
    res.json(result)
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Enter a valid test email address') : error)
  }
})

adminRouter.post('/payouts', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') throw new HttpError(403, 'Only a pharmacy lead can record a payout')
    const body = z.object({ amount: z.number().positive(), note: z.string().max(160).optional() }).parse(req.body)
    await prisma.payout.create({ data: { amount: dec(body.amount), note: body.note?.trim() || 'Manual payout' } })
    const currency = await getActiveCurrencyConfig()
    const amountLabel =
      currency.code === 'USD'
        ? `$${body.amount.toFixed(2)}`
        : `${currency.symbol} ${body.amount.toLocaleString(currency.locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
    await prisma.notice.create({
      data: {
        title: 'Payout recorded',
        body: body.note?.trim() || `${amountLabel} marked for settlement.`,
        at: 'Just now',
        page: 'reports',
      },
    })
    res.status(204).end()
  } catch (error) {
    next(zodFail(error))
  }
})


