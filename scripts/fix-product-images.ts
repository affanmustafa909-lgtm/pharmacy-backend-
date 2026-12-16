import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
const bySku: Record<string, string> = {
  'HER-CAL-090': '/uploads/products/HER-CAL-090.jpg',
  'HER-WMV-060': '/uploads/products/HER-WMV-060.jpg',
  'HER-YAK-020': '/uploads/products/HER-YAK-020.jpg',
  'HER-PAN-020': '/uploads/products/HER-YAK-020.jpg',
  'HER-CALP-100': '/uploads/products/HER-YAK-020.jpg',
  'HER-IMC-060': '/uploads/products/HER-IMC-060.jpg',
  'HER-LOR-030': '/uploads/products/HER-LOR-030.jpg',
  'HER-GLU-050': '/uploads/products/HER-GLU-050.jpg',
}

async function main() {
  const products = await prisma.product.findMany({ select: { id: true, sku: true, imageUrl: true } })
  let updated = 0
  for (const p of products) {
    const mapped = bySku[p.sku] ?? '/uploads/products/HER-YAK-020.jpg'
    if (p.imageUrl !== mapped) {
      await prisma.product.update({ where: { id: p.id }, data: { imageUrl: mapped } })
      updated++
    }
  }
  console.log(`products=${products.length} updated=${updated}`)
}

main().finally(() => prisma.$disconnect())
