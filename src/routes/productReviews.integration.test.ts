import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'

const app = createApp()
const stamp = Date.now()
let server: http.Server
let baseUrl = ''

let adminUser: { id: string; email: string; name: string }
let ownerStaff: { id: string; email: string; name: string }
let authModPharmacist: { id: string; email: string; name: string }
let authModManager: { id: string; email: string; name: string }
let medOnlyPharmacist: { id: string; email: string; name: string }
let unauthManager: { id: string; email: string; name: string }
let orderStaff: { id: string; email: string; name: string }
let customerA: { id: string; email: string; name: string }
let customerB: { id: string; email: string; name: string }

let storeId = ''
let product1Id = ''
let product2Id = ''
let deliveredOrderNumber = ''
let deliveredItem1Id = ''
let deliveredItem2Id = ''
let pendingItemId = ''
let uploadedPhotoUrl = ''
let rejectedPhotoUrl = ''

const createdUserIds: string[] = []
const createdProductIds: string[] = []
const createdOrderIds: string[] = []
const createdReviewPaths: string[] = []

function headersFor(
  user: { id: string; email: string; name: string },
  role: 'ADMIN' | 'STAFF' | 'CUSTOMER',
  sId: string | null = null,
) {
  return {
    Authorization: `Bearer ${signToken({
      id: user.id,
      email: user.email,
      name: user.name,
      role,
      storeId: sId,
    })}`,
  }
}

async function api(
  method: string,
  reqPath: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
) {
  const response = await fetch(`${baseUrl}${reqPath}`, {
    method,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  const text = await response.text()
  return { status: response.status, body: text ? JSON.parse(text) : null }
}

before(async () => {
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo
      baseUrl = `http://127.0.0.1:${addr.port}`
      resolve()
    })
  })

  const pw = await hashPassword('TestPass123!')
  const store = await prisma.store.findFirst({ where: { status: 'active' } })
  assert.ok(store, 'Expected active seeded store')
  storeId = store.id

  adminUser = await prisma.user.create({
    data: { email: `pr-admin-${stamp}@test.local`, name: 'PR Admin', role: 'ADMIN', passwordHash: pw },
  })
  ownerStaff = await prisma.user.create({
    data: {
      email: `pr-owner-${stamp}@test.local`,
      name: 'PR Owner',
      role: 'STAFF',
      deskRole: 'OWNER',
      storeId,
      passwordHash: pw,
    },
  })
  await prisma.storeAssignment.create({
    data: { userId: ownerStaff.id, storeId, deskRole: 'OWNER' },
  })
  authModPharmacist = await prisma.user.create({
    data: {
      email: `pr-mod-pharm-${stamp}@test.local`,
      name: 'PR Mod Pharm',
      role: 'STAFF',
      deskRole: 'PHARMACIST',
      canVerifyMedicines: false,
      canModerateProductReviews: true,
      storeId,
      passwordHash: pw,
    },
  })
  await prisma.storeAssignment.create({
    data: {
      userId: authModPharmacist.id,
      storeId,
      deskRole: 'PHARMACIST',
      canVerifyMedicines: false,
      canModerateProductReviews: true,
    },
  })
  authModManager = await prisma.user.create({
    data: {
      email: `pr-mod-mgr-${stamp}@test.local`,
      name: 'PR Mod Manager',
      role: 'STAFF',
      deskRole: 'STORE_MANAGER',
      canModerateProductReviews: true,
      storeId,
      passwordHash: pw,
    },
  })
  await prisma.storeAssignment.create({
    data: {
      userId: authModManager.id,
      storeId,
      deskRole: 'STORE_MANAGER',
      canModerateProductReviews: true,
    },
  })
  medOnlyPharmacist = await prisma.user.create({
    data: {
      email: `pr-med-only-${stamp}@test.local`,
      name: 'PR Med Only Pharm',
      role: 'STAFF',
      deskRole: 'PHARMACIST',
      canVerifyMedicines: true,
      canModerateProductReviews: false,
      storeId,
      passwordHash: pw,
    },
  })
  await prisma.storeAssignment.create({
    data: {
      userId: medOnlyPharmacist.id,
      storeId,
      deskRole: 'PHARMACIST',
      canVerifyMedicines: true,
      canModerateProductReviews: false,
    },
  })
  unauthManager = await prisma.user.create({
    data: {
      email: `pr-unauth-mgr-${stamp}@test.local`,
      name: 'PR Unauth Manager',
      role: 'STAFF',
      deskRole: 'STORE_MANAGER',
      canModerateProductReviews: false,
      storeId,
      passwordHash: pw,
    },
  })
  await prisma.storeAssignment.create({
    data: {
      userId: unauthManager.id,
      storeId,
      deskRole: 'STORE_MANAGER',
      canModerateProductReviews: false,
    },
  })
  orderStaff = await prisma.user.create({
    data: {
      email: `pr-order-staff-${stamp}@test.local`,
      name: 'PR Order Staff',
      role: 'STAFF',
      deskRole: 'ORDER_STAFF',
      canVerifyMedicines: true,
      canModerateProductReviews: true,
      storeId,
      passwordHash: pw,
    },
  })
  await prisma.storeAssignment.create({
    data: {
      userId: orderStaff.id,
      storeId,
      deskRole: 'ORDER_STAFF',
      canVerifyMedicines: true,
      canModerateProductReviews: true,
    },
  })
  customerA = await prisma.user.create({
    data: { email: `pr-custA-${stamp}@test.local`, name: 'Alice Customer', role: 'CUSTOMER', passwordHash: pw },
  })
  customerB = await prisma.user.create({
    data: { email: `pr-custB-${stamp}@test.local`, name: 'Bob Customer', role: 'CUSTOMER', passwordHash: pw },
  })
  createdUserIds.push(
    adminUser.id,
    ownerStaff.id,
    authModPharmacist.id,
    authModManager.id,
    medOnlyPharmacist.id,
    unauthManager.id,
    orderStaff.id,
    customerA.id,
    customerB.id,
  )

  const p1 = await prisma.product.create({
    data: {
      storeId,
      sku: `PR-P1-${stamp}`,
      name: `PR Panadol ${stamp}`,
      brand: 'GSK',
      imageUrl: '/uploads/products/panadol.png',
      price: 100,
      stock: 10,
      published: true,
      onlineSale: true,
    },
  })
  const p2 = await prisma.product.create({
    data: {
      storeId,
      sku: `PR-P2-${stamp}`,
      name: `PR Calpol ${stamp}`,
      brand: 'GSK',
      imageUrl: '/uploads/products/calpol.png',
      price: 150,
      stock: 10,
      published: true,
      onlineSale: true,
    },
  })
  product1Id = p1.id
  product2Id = p2.id
  createdProductIds.push(p1.id, p2.id)

  deliveredOrderNumber = `HERA-PR-D-${stamp}`
  const delivOrder = await prisma.order.create({
    data: {
      number: deliveredOrderNumber,
      customerId: customerA.id,
      storeId,
      status: 'delivered',
      deliveryType: 'pickup',
      paymentLabel: 'Cash on delivery',
      productSubtotal: 250,
      deliveryCharge: 0,
      serviceCharge: 0,
      bfpCharge: 0,
      total: 250,
      items: {
        create: [
          { productId: p1.id, name: p1.name, sku: p1.sku, unitPrice: 100, quantity: 1, lineTotal: 100 },
          { productId: p2.id, name: p2.name, sku: p2.sku, unitPrice: 150, quantity: 1, lineTotal: 150 },
        ],
      },
    },
    include: { items: true },
  })
  deliveredItem1Id = delivOrder.items[0].id
  deliveredItem2Id = delivOrder.items[1].id
  createdOrderIds.push(delivOrder.id)

  const pendOrder = await prisma.order.create({
    data: {
      number: `HERA-PR-P-${stamp}`,
      customerId: customerA.id,
      storeId,
      status: 'placed',
      deliveryType: 'pickup',
      paymentLabel: 'Cash on delivery',
      productSubtotal: 100,
      deliveryCharge: 0,
      serviceCharge: 0,
      bfpCharge: 0,
      total: 100,
      items: {
        create: [{ productId: p1.id, name: p1.name, sku: p1.sku, unitPrice: 100, quantity: 1, lineTotal: 100 }],
      },
    },
    include: { items: true },
  })
  pendingItemId = pendOrder.items[0].id
  createdOrderIds.push(pendOrder.id)
})

after(async () => {
  for (const rel of createdReviewPaths) {
    const filename = path.basename(rel)
    const abs = path.resolve('uploads', 'reviews', filename)
    if (fs.existsSync(abs)) fs.unlinkSync(abs)
  }
  await prisma.customerNotification.deleteMany({ where: { customerId: { in: createdUserIds } } })
  if (createdOrderIds.length) await prisma.order.deleteMany({ where: { id: { in: createdOrderIds } } })
  if (createdProductIds.length) await prisma.product.deleteMany({ where: { id: { in: createdProductIds } } })
  if (createdUserIds.length) await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  await prisma.$disconnect()
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

test('Dedicated review moderation permissions are independent of medicine verification', async () => {
  // ADMIN and OWNER allowed
  assert.equal((await api('GET', '/admin/reviews', { headers: headersFor(adminUser, 'ADMIN') })).status, 200)
  assert.equal((await api('GET', '/admin/reviews', { headers: headersFor(ownerStaff, 'STAFF', storeId) })).status, 200)

  // Authorized pharmacist (canModerateProductReviews=true, canVerifyMedicines=false) -> 200 reviews, 403 scanner
  assert.equal((await api('GET', '/admin/reviews', { headers: headersFor(authModPharmacist, 'STAFF', storeId) })).status, 200)
  assert.equal((await api('GET', '/admin/pending-medicines', { headers: headersFor(authModPharmacist, 'STAFF', storeId) })).status, 403)

  // Authorized store manager -> 200 reviews
  assert.equal((await api('GET', '/admin/reviews', { headers: headersFor(authModManager, 'STAFF', storeId) })).status, 200)

  // Pharmacist with canVerifyMedicines=true ONLY -> 403 reviews, 200 scanner
  assert.equal((await api('GET', '/admin/reviews', { headers: headersFor(medOnlyPharmacist, 'STAFF', storeId) })).status, 403)
  assert.equal((await api('GET', '/admin/pending-medicines', { headers: headersFor(medOnlyPharmacist, 'STAFF', storeId) })).status, 200)

  // Store manager without permission -> 403
  assert.equal((await api('GET', '/admin/reviews', { headers: headersFor(unauthManager, 'STAFF', storeId) })).status, 403)

  // ORDER_STAFF even with both flags true -> 403
  assert.equal((await api('GET', '/admin/reviews', { headers: headersFor(orderStaff, 'STAFF', storeId) })).status, 403)
})

test('Multi-product reviews, magic-byte validation, and private/public photo visibility', async () => {
  const pngBytes = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  )

  // 1) Spoofed PNG (wrong magic bytes) must be rejected (400)
  const spoofForm = new FormData()
  spoofForm.append('rating', '5')
  spoofForm.append('comment', 'Spoofed image')
  spoofForm.append('photos', new Blob(['not actually a png!'], { type: 'image/png' }), 'spoof.png')
  const spoofRes = await fetch(`${baseUrl}/reviews/order-items/${deliveredItem1Id}`, {
    method: 'POST',
    headers: headersFor(customerA, 'CUSTOMER'),
    body: spoofForm,
  })
  assert.equal(spoofRes.status, 400)

  // 2) Valid PNG upload on item 1 -> /reviews/photos/...
  const form1 = new FormData()
  form1.append('rating', '5')
  form1.append('comment', 'Panadol arrived sealed and fresh.')
  form1.append('photos', new Blob([pngBytes], { type: 'image/png' }), 'panadol.png')
  const res1 = await fetch(`${baseUrl}/reviews/order-items/${deliveredItem1Id}`, {
    method: 'POST',
    headers: headersFor(customerA, 'CUSTOMER'),
    body: form1,
  })
  const body1 = (await res1.json()) as { review: { id: string; status: string; photos: string[] } }
  assert.equal(res1.status, 201)
  assert.equal(body1.review.status, 'pending')
  uploadedPhotoUrl = body1.review.photos[0]
  assert.ok(uploadedPhotoUrl.startsWith('/reviews/photos/'))
  createdReviewPaths.push(uploadedPhotoUrl)

  // 3) Valid PNG upload on item 2 from SAME order
  const form2 = new FormData()
  form2.append('rating', '2')
  form2.append('comment', 'Box was slightly dented.')
  form2.append('photos', new Blob([pngBytes], { type: 'image/png' }), 'calpol.png')
  const res2 = await fetch(`${baseUrl}/reviews/order-items/${deliveredItem2Id}`, {
    method: 'POST',
    headers: headersFor(customerA, 'CUSTOMER'),
    body: form2,
  })
  const body2 = (await res2.json()) as { review: { id: string; status: string; photos: string[] } }
  assert.equal(res2.status, 201)
  rejectedPhotoUrl = body2.review.photos[0]
  createdReviewPaths.push(rejectedPhotoUrl)

  // 4) Direct /uploads/reviews/... static access is blocked (403)
  const rawStatic = await fetch(`${baseUrl}/uploads/reviews/${path.basename(uploadedPhotoUrl)}`)
  assert.equal(rawStatic.status, 403)

  // 5) Pending photo visibility: unauth=401, other customer=403, medOnlyPharmacist=403, owner customerA=200, authModPharmacist=200
  assert.equal((await fetch(`${baseUrl}${uploadedPhotoUrl}`)).status, 401)
  assert.equal((await fetch(`${baseUrl}${uploadedPhotoUrl}`, { headers: headersFor(customerB, 'CUSTOMER') })).status, 403)
  assert.equal((await fetch(`${baseUrl}${uploadedPhotoUrl}`, { headers: headersFor(medOnlyPharmacist, 'STAFF', storeId) })).status, 403)
  assert.equal((await fetch(`${baseUrl}${uploadedPhotoUrl}`, { headers: headersFor(customerA, 'CUSTOMER') })).status, 200)
  assert.equal((await fetch(`${baseUrl}${uploadedPhotoUrl}`, { headers: headersFor(authModPharmacist, 'STAFF', storeId) })).status, 200)

  // 6) Approve item 1 -> photo becomes publicly accessible (200) and Product rating updates
  const approve1 = await api('POST', `/admin/reviews/${body1.review.id}/decision`, {
    headers: headersFor(authModPharmacist, 'STAFF', storeId),
    body: { action: 'approve', notes: 'Approved' },
  })
  assert.equal(approve1.status, 200)
  assert.equal((await fetch(`${baseUrl}${uploadedPhotoUrl}`)).status, 200)

  const dbP1 = await prisma.product.findUnique({ where: { id: product1Id } })
  assert.equal(dbP1?.rating, 5)
  assert.equal(dbP1?.reviewCount, 1)

  // 7) Reject item 2 -> photo stays blocked publicly (401), blocked for other customer (403), visible to owner/moderator (200)
  const reject2 = await api('POST', `/admin/reviews/${body2.review.id}/decision`, {
    headers: headersFor(adminUser, 'ADMIN'),
    body: { action: 'reject', notes: 'Off-topic' },
  })
  assert.equal(reject2.status, 200)
  assert.equal((await fetch(`${baseUrl}${rejectedPhotoUrl}`)).status, 401)
  assert.equal((await fetch(`${baseUrl}${rejectedPhotoUrl}`, { headers: headersFor(customerB, 'CUSTOMER') })).status, 403)
  assert.equal((await fetch(`${baseUrl}${rejectedPhotoUrl}`, { headers: headersFor(customerA, 'CUSTOMER') })).status, 200)
  assert.equal((await fetch(`${baseUrl}${rejectedPhotoUrl}`, { headers: headersFor(adminUser, 'ADMIN') })).status, 200)
  const dbP2 = await prisma.product.findUnique({ where: { id: product2Id } })
  assert.equal(dbP2?.rating, 0)
  assert.equal(dbP2?.reviewCount, 0)
})

test('Duplicate, ownership, undelivered, and path traversal guards', async () => {
  const dup = await api('POST', `/reviews/order-items/${deliveredItem1Id}`, {
    headers: headersFor(customerA, 'CUSTOMER'),
    body: { rating: 4, comment: 'Duplicate attempt' },
  })
  assert.equal(dup.status, 409)

  const other = await api('POST', `/reviews/order-items/${pendingItemId}`, {
    headers: headersFor(customerB, 'CUSTOMER'),
    body: { rating: 5, comment: 'Not my order' },
  })
  assert.equal(other.status, 403)

  const undeliv = await api('POST', `/reviews/order-items/${pendingItemId}`, {
    headers: headersFor(customerA, 'CUSTOMER'),
    body: { rating: 5, comment: 'Not delivered' },
  })
  assert.equal(undeliv.status, 400)
  assert.equal(undeliv.body.code, 'ORDER_NOT_COMPLETED')

  const trav = await fetch(`${baseUrl}/reviews/photos/..%2F..%2Fpackage.json`)
  assert.ok(trav.status === 400 || trav.status === 404)
})
