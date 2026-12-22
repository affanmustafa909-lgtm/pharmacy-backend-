import type { Prisma, ScanMethod, ScanResultStatus } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'

export async function recordScanHistory(input: {
  customerId: string
  method: ScanMethod
  status: ScanResultStatus
  barcode?: string | null
  queryText?: string
  ocrTextPreview?: string
  imageUrl?: string
  matchLabel?: string
  productId?: string | null
  medicineId?: string | null
  pendingMedicineId?: string | null
  storeId?: string | null
  meta?: Prisma.InputJsonValue
  clientId?: string | null
}) {
  const clientId = input.clientId?.trim() || null
  if (clientId) {
    const existing = await prisma.scanHistory.findFirst({
      where: { customerId: input.customerId, clientId },
    })
    if (existing) return existing
  }

  try {
    return await prisma.scanHistory.create({
      data: {
        customerId: input.customerId,
        method: input.method,
        status: input.status,
        barcode: input.barcode?.trim() || null,
        queryText: (input.queryText || '').slice(0, 500),
        ocrTextPreview: (input.ocrTextPreview || '').slice(0, 1000),
        imageUrl: input.imageUrl || '',
        matchLabel: input.matchLabel || '',
        productId: input.productId || null,
        medicineId: input.medicineId || null,
        pendingMedicineId: input.pendingMedicineId || null,
        storeId: input.storeId || null,
        meta: input.meta ?? {},
        clientId,
      },
    })
  } catch (error) {
    // Concurrent offline sync retries may race on the unique (customerId, clientId).
    if (clientId) {
      const raced = await prisma.scanHistory.findFirst({
        where: { customerId: input.customerId, clientId },
      })
      if (raced) return raced
    }
    throw error
  }
}

export async function syncOfflineScanHistory(input: {
  customerId: string
  items: Array<{
    clientId: string
    method: ScanMethod
    status: ScanResultStatus
    barcode?: string | null
    queryText?: string
    matchLabel?: string
    productId?: string | null
    medicineId?: string | null
    storeId?: string | null
    createdAt?: string
    meta?: Prisma.InputJsonValue
  }>
}) {
  const results: Array<{ clientId: string; id: string; created: boolean }> = []
  for (const item of input.items.slice(0, 50)) {
    const clientId = item.clientId.trim()
    if (!clientId) continue
    const before = await prisma.scanHistory.findFirst({
      where: { customerId: input.customerId, clientId },
      select: { id: true },
    })
    const row = await recordScanHistory({
      customerId: input.customerId,
      method: item.method,
      status: item.status,
      barcode: item.barcode,
      queryText: item.queryText,
      matchLabel: item.matchLabel,
      productId: item.productId,
      medicineId: item.medicineId,
      storeId: item.storeId,
      clientId,
      meta: {
        ...(typeof item.meta === 'object' && item.meta && !Array.isArray(item.meta)
          ? (item.meta as Record<string, unknown>)
          : {}),
        offlineSynced: true,
        clientCreatedAt: item.createdAt || null,
      } as Prisma.InputJsonValue,
    })
    results.push({ clientId, id: row.id, created: !before })
  }
  return { synced: results.length, results }
}

export async function listScanHistory(input: {
  customerId: string
  page?: number
  limit?: number
}) {
  const page = Math.max(1, input.page || 1)
  const limit = Math.min(50, Math.max(1, input.limit || 20))
  const skip = (page - 1) * limit
  const where = { customerId: input.customerId }
  const [total, items] = await Promise.all([
    prisma.scanHistory.count({ where }),
    prisma.scanHistory.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
      include: {
        product: {
          select: {
            id: true,
            name: true,
            brand: true,
            genericName: true,
            strength: true,
            unitLabel: true,
            imageUrl: true,
            published: true,
            held: true,
            onlineSale: true,
            storeId: true,
          },
        },
        pendingMedicine: {
          select: { id: true, status: true, nameHint: true, barcode: true },
        },
      },
    }),
  ])
  return { page, limit, total, items }
}

export async function getScanHistoryItem(input: { customerId: string; id: string }) {
  const item = await prisma.scanHistory.findFirst({
    where: { id: input.id, customerId: input.customerId },
    include: {
      product: true,
      pendingMedicine: true,
      medicine: true,
    },
  })
  if (!item) throw new HttpError(404, 'Scan history item not found')
  return item
}

export async function deleteScanHistoryItem(input: { customerId: string; id: string }) {
  const existing = await prisma.scanHistory.findFirst({
    where: { id: input.id, customerId: input.customerId },
    select: { id: true },
  })
  if (!existing) throw new HttpError(404, 'Scan history item not found')
  await prisma.scanHistory.delete({ where: { id: existing.id } })
}

export async function deleteAllScanHistory(customerId: string) {
  const result = await prisma.scanHistory.deleteMany({ where: { customerId } })
  return { deleted: result.count }
}
