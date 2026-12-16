/**
 * One-shot: add Nutrifactor Normega 1000 to every active store catalog.
 * Run: npx tsx scripts/add-normega-1000.ts
 */
import fs from 'node:fs'
import path from 'node:path'
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

const BARCODE = '8964003250232'
const SKU = 'NTF-NORMEGA-1000'
const NAME = 'Normega 1000 Omega-3 Fish Oil'
const PRICE = 1800
const STOCK = 10
const BATCH = 'NML118'
const EXPIRY = '05/2028'
const UNIT = '30 softgels'
const CATEGORY = 'Supplements'
const DESCRIPTION =
  'Fish Oil USP 1000 mg softgel (EPA 180 mg, DHA 120 mg). Purified & clear. Take 1 softgel 1–2 times daily with a meal or as directed by a physician. Nutrifactor Laboratories (Pvt.) Ltd.'

async function ensureCategory(name: string) {
  const existing = await prisma.category.findFirst({ where: { name } })
  if (existing) return existing
  return prisma.category.create({ data: { name } })
}

async function ensureCompany(name: string) {
  const existing = await prisma.company.findUnique({ where: { name } })
  if (existing) return existing
  return prisma.company.create({ data: { name, code: 'NTF' } })
}

async function ensureMedicine() {
  const existing = await prisma.medicine.findFirst({
    where: {
      OR: [
        { canonicalName: 'Normega 1000' },
        { brand: 'Nutrifactor', strength: '1000mg', dosageForm: 'Softgel', genericName: 'Omega-3 Fish Oil' },
      ],
    },
  })
  if (existing) return existing
  return prisma.medicine.create({
    data: {
      canonicalName: 'Normega 1000',
      genericName: 'Omega-3 Fish Oil',
      brand: 'Nutrifactor',
      manufacturer: 'Nutrifactor Laboratories (Pvt.) Ltd.',
      strength: '1000mg',
      dosageForm: 'Softgel',
    },
  })
}

function copyLabelImage(): string {
  const srcCandidates = [
    path.resolve(
      'C:/Users/ALAM PC/.cursor/projects/e-Dev-pharmacy-projects/assets/060f17c9-3a5d-46c9-a256-715cbface5c2-b22e29bc-68be-4385-a003-bcae273e1063.jpg',
    ),
    path.resolve(
      'C:/Users/ALAM PC/.cursor/projects/e-Dev-pharmacy-projects/assets/8aaff2f6-e6f8-4883-8b05-224288cebe00-f2b5c1b7-c776-4625-a65e-e74b68671185.jpg',
    ),
  ]
  const src = srcCandidates.find((p) => fs.existsSync(p))
  if (!src) return ''
  const destDir = path.resolve('uploads/products')
  fs.mkdirSync(destDir, { recursive: true })
  const destName = `${SKU}.jpg`
  const dest = path.join(destDir, destName)
  fs.copyFileSync(src, dest)
  return `/uploads/products/${destName}`
}

async function main() {
  const company = await ensureCompany('Nutrifactor')
  const category = await ensureCategory(CATEGORY)
  const medicine = await ensureMedicine()
  const imageUrl = copyLabelImage()

  const stores = await prisma.store.findMany({
    where: { status: 'active' },
    select: { id: true, name: true },
    orderBy: { name: 'asc' },
  })

  if (!stores.length) throw new Error('No active stores found')

  const results: Array<{ store: string; action: string; productId: string }> = []

  for (const store of stores) {
    const existing = await prisma.product.findFirst({
      where: {
        storeId: store.id,
        OR: [{ barcode: BARCODE }, { sku: SKU }],
      },
    })

    if (existing) {
      const updated = await prisma.product.update({
        where: { id: existing.id },
        data: {
          sku: SKU,
          barcode: BARCODE,
          name: NAME,
          brand: company.name,
          genericName: 'Omega-3 Fish Oil',
          strength: '1000mg',
          category: CATEGORY,
          categoryId: category.id,
          companyId: company.id,
          medicineId: medicine.id,
          unitLabel: UNIT,
          description: DESCRIPTION,
          price: PRICE,
          batch: BATCH,
          expiry: EXPIRY,
          published: true,
          onlineSale: true,
          held: false,
          rxRequired: false,
          imageUrl: imageUrl || existing.imageUrl,
        },
      })
      results.push({ store: store.name, action: 'updated', productId: updated.id })
      continue
    }

    const created = await prisma.product.create({
      data: {
        storeId: store.id,
        sku: SKU,
        barcode: BARCODE,
        name: NAME,
        brand: company.name,
        genericName: 'Omega-3 Fish Oil',
        strength: '1000mg',
        category: CATEGORY,
        categoryId: category.id,
        companyId: company.id,
        medicineId: medicine.id,
        unitLabel: UNIT,
        description: DESCRIPTION,
        price: PRICE,
        stock: STOCK,
        batch: BATCH,
        expiry: EXPIRY,
        published: true,
        onlineSale: true,
        held: false,
        rxRequired: false,
        lowStockAlerts: true,
        imageUrl,
      },
    })

    await prisma.inventoryBatch.create({
      data: {
        productId: created.id,
        storeId: store.id,
        batchNumber: BATCH,
        quantity: STOCK,
        expiry: EXPIRY,
      },
    })

    await prisma.stockMovement.create({
      data: {
        productId: created.id,
        storeId: store.id,
        quantity: STOCK,
        reason: 'restock',
        note: 'Initial stock — Normega 1000 label intake',
        batchNumber: BATCH,
      },
    })

    results.push({ store: store.name, action: 'created', productId: created.id })
  }

  console.log(
    JSON.stringify(
      {
        barcode: BARCODE,
        sku: SKU,
        companyId: company.id,
        medicineId: medicine.id,
        categoryId: category.id,
        imageUrl,
        results,
      },
      null,
      2,
    ),
  )
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
