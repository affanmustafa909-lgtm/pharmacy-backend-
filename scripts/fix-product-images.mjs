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
const products = await prisma.product.findMany({ select: { id: true, sku: true, name: true, imageUrl: true } })
let updated = 0
for (const p of products) {
  const mapped = bySku[p.sku] || '/uploads/products/HER-YAK-020.jpg'
  if (!p.imageUrl || !p.imageUrl.includes('/uploads/products/')) {
    await prisma.product.update({ where: { id: p.id }, data: { imageUrl: mapped } })
    updated++
  } else if (!(p.imageUrl in Object.values(bySku).reduce((a,v)=>(a[v]=true,a),{} as Record<string,boolean>)) && !bySku[p.sku]) {
    // keep existing path if file might exist; otherwise remap by sku
  }
  // Always refresh known seed SKUs to our generated files
  if (bySku[p.sku] && p.imageUrl !== bySku[p.sku]) {
    await prisma.product.update({ where: { id: p.id }, data: { imageUrl: bySku[p.sku] } })
    updated++
  }
}
console.log(JSON.stringify({ total: products.length, updated, sample: products.slice(0,3) }))
await prisma.$disconnect()
