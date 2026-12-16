import { prisma } from '../lib/prisma.js'
import { HttpError } from '../lib/http.js'

function slugName(value: string) {
  return value.trim().replace(/\s+/g, ' ')
}

/** Ensure a Category row exists and return it. Syncs Product.category string via caller. */
export async function ensureCategory(name?: string | null) {
  const trimmed = slugName(name || '')
  if (!trimmed) return null
  return prisma.category.upsert({
    where: { name: trimmed },
    create: { name: trimmed },
    update: {},
  })
}

/** Ensure a Company row exists and return it. Brand string syncs via caller. */
export async function ensureCompany(name?: string | null, code?: string | null) {
  const trimmed = slugName(name || '')
  if (!trimmed) return null
  return prisma.company.upsert({
    where: { name: trimmed },
    create: { name: trimmed, code: (code || '').trim() },
    update: code != null ? { code: String(code).trim() } : {},
  })
}

export async function normalizeBarcode(value?: string | null) {
  const code = String(value ?? '').trim()
  return code || null
}

export async function assertBarcodeAvailable(input: {
  storeId: string
  barcode: string | null
  excludeProductId?: string
}) {
  if (!input.barcode) return
  const existing = await prisma.product.findFirst({
    where: {
      storeId: input.storeId,
      barcode: input.barcode,
      ...(input.excludeProductId ? { id: { not: input.excludeProductId } } : {}),
    },
    select: { id: true, name: true },
  })
  if (existing) {
    throw new HttpError(409, `Barcode ${input.barcode} is already used by ${existing.name}`)
  }
}

export async function lookupProductByCode(input: {
  code: string
  storeId?: string
}) {
  const code = input.code.trim()
  if (!code) throw new HttpError(400, 'Enter a barcode, QR payload, or SKU')

  const whereStore = input.storeId ? { storeId: input.storeId } : {}

  const byBarcode = await prisma.product.findFirst({
    where: {
      ...whereStore,
      barcode: code,
      held: false,
      published: true,
    },
    include: { store: true, categoryRef: true, company: true },
  })
  if (byBarcode) return byBarcode

  const bySku = await prisma.product.findFirst({
    where: {
      ...whereStore,
      sku: { equals: code, mode: 'insensitive' },
      held: false,
      published: true,
    },
    include: { store: true, categoryRef: true, company: true },
  })
  if (bySku) return bySku

  // QR payloads may embed sku= or barcode= query-style text
  const skuMatch = code.match(/(?:sku|barcode|code)=([A-Za-z0-9._-]+)/i)
  if (skuMatch?.[1]) {
    return lookupProductByCode({ code: skuMatch[1], storeId: input.storeId })
  }

  return null
}
