/**
 * One-shot Railway production import: 250 dummy medicines with approved allocation.
 * Usage (do not print DATABASE_URL):
 *   set PRODUCTION_DATABASE_URL=postgresql://...
 *   npx tsx scripts/import-hera-250-railway.ts
 * Or place URL in pharmacy-backend-/.env.railway (single line DATABASE_URL=...)
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execSync } from 'node:child_process'

const EXCEL = String.raw`E:\Downloads\Hera_Dummy_Medicines_250.xlsx`
const ALLOCATION: Array<{ code: string; count: number }> = [
  { code: 'ALI', count: 48 },
  { code: 'CTY', count: 66 },
  { code: 'HCP', count: 75 },
  { code: 'NEW', count: 61 },
]
const PROD_API = 'https://hera-api-production-fd853786.up.railway.app'
const STORE_IDS: Record<string, string> = {
  ALI: 'cmwvzvsid0000vh584vtgg8tq',
  CTY: 'cmwvzvsk20001vh58licbjo86',
  HCP: 'cmwvzvsk50002vh58wx848b72',
  NEW: 'cmwvzvsk80003vh58qpvarkbn',
}

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const backendRoot = path.resolve(__dirname, '..')

function parseDbLine(line: string) {
  const idx = line.indexOf('=')
  if (idx < 0) return ''
  return line
    .slice(idx + 1)
    .trim()
    .replace(/^["']|["']$/g, '')
}

function readUrlFromEnvFile(filePath: string) {
  if (!fs.existsSync(filePath)) return ''
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    if (line.startsWith('PRODUCTION_DATABASE_URL=')) return parseDbLine(line)
    if (line.startsWith('DATABASE_URL=') && line.includes('railway')) return parseDbLine(line)
  }
  return ''
}

function loadProductionDatabaseUrl(): string {
  if (process.env.PRODUCTION_DATABASE_URL?.trim()) return process.env.PRODUCTION_DATABASE_URL.trim()
  if (process.env.DATABASE_URL?.includes('railway')) return process.env.DATABASE_URL.trim()
  const fromRail = readUrlFromEnvFile(path.join(backendRoot, '.env.railway'))
  if (fromRail) return fromRail
  const fromBackendEnv = readUrlFromEnvFile(path.join(backendRoot, '.env'))
  if (fromBackendEnv) return fromBackendEnv
  const fromRootEnv = readUrlFromEnvFile(path.resolve(backendRoot, '..', 'env'))
  if (fromRootEnv) return fromRootEnv
  throw new Error(
    'Production DATABASE_URL not configured. Set PRODUCTION_DATABASE_URL (env or E:\\Dev\\pharmacy-projects\\env) or pharmacy-backend-/.env.railway',
  )
}

function assignStoreCode(rowIndex: number): string {
  let cursor = rowIndex
  for (const block of ALLOCATION) {
    if (cursor < block.count) return block.code
    cursor -= block.count
  }
  throw new Error(`Row index ${rowIndex} exceeds allocation`)
}

async function backupDatabase(databaseUrl: string) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const dir = path.resolve(backendRoot, '..', '_backups')
  fs.mkdirSync(dir, { recursive: true })
  const out = path.join(dir, `railway-hera-production-pre-250-import-${ts}.dump`)
  const hostDir = dir.replace(/\\/g, '/')
  try {
    execSync(
      `docker run --rm -e DATABASE_URL -v "${hostDir}:/backup" postgres:16-alpine sh -c "pg_dump -Fc \"$DATABASE_URL\" -f /backup/temp-pre250.dump"`,
      {
        env: { ...process.env, DATABASE_URL: databaseUrl },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    fs.renameSync(path.join(dir, 'temp-pre250.dump'), out)
  } catch {
    execSync(`pg_dump -Fc -f "${out}" "${databaseUrl}"`, { stdio: ['ignore', 'pipe', 'pipe'] })
  }
  const size = fs.statSync(out).size
  return { path: out, sizeBytes: size }
}

async function fetchCatalogCounts() {
  const counts: Record<string, number> = {}
  for (const [code, id] of Object.entries(STORE_IDS)) {
    let page = 1
    let total = 0
    for (;;) {
      const res = await fetch(`${PROD_API}/catalog/products?storeId=${id}&page=${page}&pageSize=100`, {
        signal: AbortSignal.timeout(30000),
      })
      if (!res.ok) throw new Error(`catalog ${code} http ${res.status}`)
      const data = (await res.json()) as { products?: unknown[] }
      const items = data.products ?? []
      total += items.length
      if (items.length < 100) break
      page++
    }
    counts[code] = total
  }
  return counts
}

async function main() {
  const databaseUrl = loadProductionDatabaseUrl()
  process.env.DATABASE_URL = databaseUrl
  const masked = databaseUrl.replace(/:\/\/([^:]+):([^@]+)@/, '://***:***@')
  console.log(`Using production database (${masked})`)

  const { workbookFromUpload, previewRows, suggestMap } = await import('../src/services/importProducts.js')
  const { dec } = await import('../src/services/money.js')
  const { PrismaClient } = await import('@prisma/client')

  const beforeApi = await fetchCatalogCounts()
  const backup = await backupDatabase(databaseUrl)
  console.log(`Backup OK: ${backup.path} (${backup.sizeBytes} bytes)`)

  const buffer = fs.readFileSync(EXCEL)
  const parsed = await workbookFromUpload(buffer)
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
    storeCode: baseMap.storeCode,
    sku: baseMap.sku,
  }

  const headers = [...parsed.headers, 'storeCode']
  map.storeCode = 'storeCode'
  const rowsWithStore = parsed.rows.map((row, index) => [...row, assignStoreCode(index)])

  const prisma = new PrismaClient()

  const preview = await previewRows(
    headers,
    rowsWithStore,
    map,
    null,
    parsed.embeddedImageUrls,
    null,
  )

  let saved = 0
  let skipped = 0
  let failed = 0

  for (const row of preview) {
    if (!row.normalized || row.errors.length > 0) {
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
              ...(n.costPrice !== undefined && n.costPrice > 0 ? { unitCost: dec(n.costPrice) } : {}),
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
            note: `Hera 250 dummy import row ${row.rowNumber}`,
            userId: null,
          },
        })
      })
      saved++
    } catch {
      failed++
    }
  }

  const storeCounts = await prisma.product.groupBy({
    by: ['storeId'],
    _count: { _all: true },
    where: { storeId: { in: Object.values(STORE_IDS) } },
  })
  const byCode: Record<string, number> = {}
  for (const [code, id] of Object.entries(STORE_IDS)) {
    byCode[code] = storeCounts.find((s) => s.storeId === id)?._count._all ?? 0
  }

  await prisma.$disconnect()

  const afterApi = await fetchCatalogCounts()

  console.log(
    JSON.stringify(
      {
        excel: EXCEL,
        backupPath: backup.path,
        backupBytes: backup.sizeBytes,
        allocation: ALLOCATION,
        import: { saved, skipped, failed, expectedSaved: 250 },
        dbProductCounts: byCode,
        dbProductTotal: Object.values(byCode).reduce((a, b) => a + b, 0),
        apiCountsBefore: beforeApi,
        apiCountsAfter: afterApi,
      },
      null,
      2,
    ),
  )

  if (saved !== 250) process.exitCode = 2
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})