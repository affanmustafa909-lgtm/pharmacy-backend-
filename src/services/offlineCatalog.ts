import { prisma } from '../lib/prisma.js'

/**
 * Offline barcode identity index.
 * Intentionally omits live stock/price as "current". Clients must treat any
 * availability fields as stale cache metadata only.
 */
export async function getOfflineMedicineIndex(input?: { storeId?: string; limit?: number }) {
  const limit = Math.min(5000, Math.max(100, input?.limit || 2000))
  const products = await prisma.product.findMany({
    where: {
      published: true,
      held: false,
      barcode: { not: null },
      ...(input?.storeId ? { storeId: input.storeId } : {}),
    },
    select: {
      id: true,
      storeId: true,
      barcode: true,
      sku: true,
      name: true,
      brand: true,
      genericName: true,
      strength: true,
      unitLabel: true,
      medicineId: true,
      medicine: {
        select: {
          id: true,
          canonicalName: true,
          genericName: true,
          brand: true,
          strength: true,
          dosageForm: true,
          monograph: {
            select: {
              verificationStatus: true,
              lastVerifiedAt: true,
              sourceName: true,
            },
          },
        },
      },
      updatedAt: true,
    },
    orderBy: { updatedAt: 'desc' },
    take: limit,
  })

  const byBarcode = new Map<
    string,
    {
      barcode: string
      medicineId: string | null
      canonicalName: string
      name: string
      brand: string
      genericName: string
      strength: string
      dosageForm: string
      unitLabel: string
      productId: string | null
      storeId: string | null
      verificationStatus: string
      lastVerifiedAt: string | null
      sourceName: string | null
      cachedAt: string
    }
  >()

  for (const product of products) {
    const barcode = String(product.barcode || '').trim()
    if (!barcode || byBarcode.has(barcode)) continue
    const medicine = product.medicine
    const monograph = medicine?.monograph
    byBarcode.set(barcode, {
      barcode,
      medicineId: product.medicineId || medicine?.id || null,
      canonicalName: medicine?.canonicalName || product.name,
      name: product.name,
      brand: product.brand || medicine?.brand || '',
      genericName: product.genericName || medicine?.genericName || '',
      strength: product.strength || medicine?.strength || '',
      dosageForm: medicine?.dosageForm || '',
      unitLabel: product.unitLabel || '',
      productId: product.id,
      storeId: product.storeId,
      verificationStatus: monograph?.verificationStatus || 'incomplete',
      lastVerifiedAt: monograph?.lastVerifiedAt?.toISOString() ?? null,
      sourceName: monograph?.sourceName || null,
      cachedAt: product.updatedAt.toISOString(),
    })
  }

  return {
    generatedAt: new Date().toISOString(),
    itemCount: byBarcode.size,
    disclaimer:
      'Offline index is identity-only. Stock, price, store availability, and interactions are never current when offline.',
    offlineOcrAvailable: false,
    offlineOcrNote:
      'On-device OCR is not available. Photo/OCR scans require connectivity to the Hera API (Tesseract on the server).',
    items: [...byBarcode.values()],
  }
}
