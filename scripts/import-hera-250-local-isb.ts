/**
 * Local-only bulk import: 250 medicines → ISB / Ms Pharmacy (skip duplicates).
 */
import fs from 'node:fs'
import { prisma } from '../src/lib/prisma.js'
import { workbookFromUpload, previewRows, suggestMap } from '../src/services/importProducts.js'
import { dec } from '../src/services/money.js'

const EXCEL = String.raw`E:\Downloads\Hera_Dummy_Medicines_250.xlsx`

function assertLocalDatabase() {
  const url = process.env.DATABASE_URL ?? ''
  if (!/localhost:5436|127\.0\.0\.1:5436/.test(url)) {
    throw new Error('Refusing to run: DATABASE_URL is not local postgres on port 5436')
  }
  if (/railway/i.test(url)) throw new Error('Refusing to run: DATABASE_URL looks like Railway')
}

async function resolveMsPharmacyStore() {
  const candidates = await prisma.store.findMany({
    where: {
      OR: [
        { code: 'ISB' },
        { name: { equals: 'Ms Pharmacy', mode: 'insensitive' } },
        { name: { contains: 'Ms Pharmacy', mode: 'insensitive' } },
      ],
    },
    select: { id: true, code: true, name: true, status: true },
  })
  if (candidates.length !== 1) {
    throw new Error(
      `Expected exactly one ISB/Ms Pharmacy store, found ${candidates.length}: ${JSON.stringify(candidates)}`,
    )
  }
  const store = candidates[0]!
  if (store.status !== 'active') throw new Error(`Store ${store.code} is not active`)
  return store
}

async function main() {
  assertLocalDatabase()
  if (!fs.existsSync(EXCEL)) throw new Error(`Excel not found: ${EXCEL}`)

  const store = await resolveMsPharmacyStore()
  const beforeCount = await prisma.product.count({ where: { storeId: store.id } })
  const beforeBatches = await prisma.inventoryBatch.count({ where: { storeId: store.id } })

  const buffer = fs.readFileSync(EXCEL)
  const parsed = await workbookFromUpload(buffer)
  if (parsed.rows.length !== 250) {
    throw new Error(`Expected 250 Excel rows, got ${parsed.rows.length}`)
  }

  const baseMap = suggestMap(parsed.headers)
  const map = {
    ...baseMap,
    name: parsed.headers.find((h) => h === 'Medicine Name') ?? baseMap.name,
    genericName: parsed.headers.find((h) => h === 'Generic Name') ?? baseMap.genericName,
    company: parsed.headers.find((h) => h === 'Company') ?? baseMap.company,
    unitLabel: parsed.headers.find((h) => h === 'Dosage Form') ?? baseMap.unitLabel,
    costPrice: parsed.headers.find((h) => h === 'Purchase Price (PKR)') ?? baseMap.costPrice,
    price: parsed.headers.find((h) => h === 'Sale Price (PKR)') ?? baseMap.price,
    stock: parsed.headers.find((h) => h === 'Stock Quantity') ?? baseMap.stock,
    expiry: parsed.headers.find((h) => h === 'Expiry Date') ?? baseMap.expiry,
    batch: parsed.headers.find((h) => h === 'Batch Number') ?? baseMap.batch,
    barcode: parsed.headers.find((h) => h === 'Barcode') ?? baseMap.barcode,
    brand: parsed.headers.find((h) => h === 'Brand') ?? baseMap.brand,
    category: parsed.headers.find((h) => h === 'Category') ?? baseMap.category,
    strength: parsed.headers.find((h) => h === 'Strength') ?? baseMap.strength,
    storeCode: 'storeCode',
    sku: baseMap.sku,
  }

  const headers = [...parsed.headers, 'storeCode']
  const rows = parsed.rows.map((row) => [...row, store.code])

  const preview = await previewRows(headers, rows, map, store.id, parsed.embeddedImageUrls, store.id)

  const invalid = preview.filter((r) => r.errors.length > 0)
  if (invalid.length > 0) {
    throw new Error(`Invalid rows: ${invalid.length} (first: row ${invalid[0]!.rowNumber} ${invalid[0]!.errors.join('; ')})`)
  }

  let saved = 0
  let skipped = 0
  let failed = 0
  const failedSamples: { rowNumber: number; error: string }[] = []

  for (const row of preview) {
    if (!row.normalized) {
      failed++
      continue
    }
    if (row.duplicate) {
      skipped++
      continue
    }
    const n = row.normalized
    try {
      const companyId = n.company
        ? (
            await prisma.company.upsert({
              where: { name: n.company },
              create: { name: n.company, code: '' },
              update: {},
              select: { id: true },
            })
          ).id
        : null
      const categoryId = n.category
        ? (
            await prisma.category.upsert({
              where: { name: n.category },
              create: { name: n.category },
              update: {},
              select: { id: true },
            })
          ).id
        : null
      const data = {
        name: n.name,
        brand: n.brand,
        companyId,
        categoryId,
        genericName: n.genericName,
        strength: n.strength,
        category: n.category,
        unitLabel: n.unitLabel,
        barcode: n.barcode || null,
        price: dec(n.price),
        stock: n.stock,
        costPrice: n.costPrice > 0 ? dec(n.costPrice) : null,
        description: n.description,
        rxRequired: n.rxRequired,
        onlineSale: n.onlineSale,
        batch: n.batch,
        expiry: n.expiry,
        imageUrl: n.imageUrl,
      }
      await prisma.$transaction(async (tx) => {
        const created = await tx.product.create({
          data: { ...data, storeId: n.storeId, sku: n.sku },
        })
        if (n.stock > 0) {
          await tx.inventoryBatch.create({
            data: {
              productId: created.id,
              storeId: n.storeId,
              batchNumber: n.batch || `IMP-${row.rowNumber}`,
              quantity: n.stock,
              ...(n.costPrice > 0 ? { unitCost: dec(n.costPrice) } : {}),
              expiry: n.expiry,
            },
          })
        }
        await tx.stockMovement.create({
          data: {
            productId: created.id,
            storeId: n.storeId,
            quantity: n.stock,
            reason: 'import',
            note: `Local Hera 250 dummy import row ${row.rowNumber}`,
            userId: null,
          },
        })
      })
      saved++
    } catch (error) {
      failed++
      if (failedSamples.length < 5) {
        failedSamples.push({
          rowNumber: row.rowNumber,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  const afterCount = await prisma.product.count({ where: { storeId: store.id } })
  const afterBatches = await prisma.inventoryBatch.count({ where: { storeId: store.id } })
  const stockSum = await prisma.product.aggregate({
    where: { storeId: store.id },
    _sum: { stock: true },
  })
  const batchQtySum = await prisma.inventoryBatch.aggregate({
    where: { storeId: store.id },
    _sum: { quantity: true },
  })

  console.log(
    JSON.stringify(
      {
        database: 'local localhost:5436',
        excel: EXCEL,
        excelRows: parsed.rows.length,
        store: { id: store.id, code: store.code, name: store.name },
        before: { products: beforeCount, inventoryBatches: beforeBatches },
        import: { saved, skipped, failed, failedSamples },
        after: {
          products: afterCount,
          inventoryBatches: afterBatches,
          productStockSum: stockSum._sum.stock,
          batchQuantitySum: batchQtySum._sum.quantity,
        },
        expectedProductsIfAllNew: beforeCount + saved,
      },
      null,
      2,
    ),
  )

  if (failed > 0) process.exitCode = 2
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  })
  .finally(() => prisma.$disconnect())