import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { isCustomerListableStore } from '../domain/pakistanLocation.js'
import { getStoreOrderEligibility } from '../domain/storeAvailability.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { resolveVisionProvider, visionCapabilityStatus } from '../services/visionProvider.js'

const app = createApp()
const stamp = Date.now()
let server: http.Server
let baseUrl = ''

let adminUser: { id: string; email: string; name: string }
let authPharmacist: { id: string; email: string; name: string }
let unauthPharmacist: { id: string; email: string; name: string }
let orderStaff: { id: string; email: string; name: string }
let customerUser: { id: string; email: string; name: string }
let storeId = ''
let otcProductId = ''
let rxProductId = ''

const createdUserIds: string[] = []
const createdPendingIds: string[] = []
const createdMedicineIds: string[] = []
const createdProductIds: string[] = []
const createdReportIds: string[] = []
const createdAssistIds: string[] = []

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
  path: string,
  options: { headers?: Record<string, string>; body?: unknown } = {},
) {
  const response = await fetch(`${baseUrl}${path}`, {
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
  const stores = await prisma.store.findMany({ where: { status: 'active', isOpen: true, acceptingOrders: true } })
  const store = stores.find((s) => isCustomerListableStore(s) && getStoreOrderEligibility(s).eligible) ?? stores[0]
  assert.ok(store, 'Expected an active customer-listable seeded store')
  storeId = store.id

  adminUser = await prisma.user.create({
    data: { email: `wf-admin-${stamp}@test.local`, name: 'WF Admin', role: 'ADMIN', passwordHash: pw },
  })
  authPharmacist = await prisma.user.create({
    data: {
      email: `wf-pharm-ok-${stamp}@test.local`,
      name: 'WF Auth Pharmacist',
      role: 'STAFF',
      deskRole: 'PHARMACIST',
      canVerifyMedicines: true,
      storeId,
      passwordHash: pw,
    },
  })
  await prisma.storeAssignment.create({
    data: { userId: authPharmacist.id, storeId, deskRole: 'PHARMACIST', canVerifyMedicines: true },
  })

  unauthPharmacist = await prisma.user.create({
    data: {
      email: `wf-pharm-no-${stamp}@test.local`,
      name: 'WF Unauth Pharmacist',
      role: 'STAFF',
      deskRole: 'PHARMACIST',
      canVerifyMedicines: false,
      storeId,
      passwordHash: pw,
    },
  })
  await prisma.storeAssignment.create({
    data: { userId: unauthPharmacist.id, storeId, deskRole: 'PHARMACIST', canVerifyMedicines: false },
  })

  orderStaff = await prisma.user.create({
    data: {
      email: `wf-order-${stamp}@test.local`,
      name: 'WF Order Staff',
      role: 'STAFF',
      deskRole: 'ORDER_STAFF',
      canVerifyMedicines: true, // Even if true, ORDER_STAFF must not verify medicines
      storeId,
      passwordHash: pw,
    },
  })
  await prisma.storeAssignment.create({
    data: { userId: orderStaff.id, storeId, deskRole: 'ORDER_STAFF', canVerifyMedicines: true },
  })

  customerUser = await prisma.user.create({
    data: { email: `wf-cust-${stamp}@test.local`, name: 'WF Customer', role: 'CUSTOMER', passwordHash: pw },
  })
  createdUserIds.push(adminUser.id, authPharmacist.id, unauthPharmacist.id, orderStaff.id, customerUser.id)

  const otc = await prisma.product.create({
    data: {
      storeId,
      sku: `WF-OTC-${stamp}`,
      barcode: `899000${String(stamp).slice(-7)}1`,
      name: `WF-Panadol ${stamp}`,
      brand: 'GSK',
      genericName: 'Paracetamol',
      strength: '500mg',
      unitLabel: '10 tablets',
      price: 120,
      stock: 15,
      rxRequired: false,
      published: true,
      onlineSale: true,
      held: false,
    },
  })
  const rx = await prisma.product.create({
    data: {
      storeId,
      sku: `WF-RX-${stamp}`,
      barcode: `899000${String(stamp).slice(-7)}2`,
      name: `WF-Augmentin ${stamp}`,
      brand: 'GSK',
      genericName: 'Amoxicillin + Clavulanic Acid',
      strength: '625mg',
      unitLabel: '6 tablets',
      price: 450,
      stock: 8,
      rxRequired: true,
      published: true,
      onlineSale: true,
      held: false,
    },
  })
  otcProductId = otc.id
  rxProductId = rx.id
  createdProductIds.push(otc.id, rx.id)
})

after(async () => {
  await prisma.scanHistory.deleteMany({ where: { customerId: { in: createdUserIds } } })
  await prisma.customerNotification.deleteMany({ where: { customerId: { in: createdUserIds } } })
  if (createdReportIds.length) await prisma.medicineInfoReport.deleteMany({ where: { id: { in: createdReportIds } } })
  if (createdAssistIds.length) await prisma.scannerAssistanceRequest.deleteMany({ where: { id: { in: createdAssistIds } } })
  if (createdPendingIds.length) await prisma.pendingMedicine.deleteMany({ where: { id: { in: createdPendingIds } } })
  if (createdProductIds.length) await prisma.product.deleteMany({ where: { id: { in: createdProductIds } } })
  if (createdMedicineIds.length) await prisma.medicine.deleteMany({ where: { id: { in: createdMedicineIds } } })
  if (createdUserIds.length) await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  await prisma.$disconnect()
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
})

test('Vision provider stays honestly unavailable without credentials', () => {
  const prevProvider = process.env.VISION_PROVIDER
  const prevKey = process.env.VISION_API_KEY
  delete process.env.VISION_PROVIDER
  delete process.env.VISION_API_KEY
  assert.equal(resolveVisionProvider(), null)
  const cap = visionCapabilityStatus()
  assert.equal(cap.visionAvailable, false)
  assert.ok(cap.visionUnavailableReason && cap.visionUnavailableReason.includes('OCR'))
  if (prevProvider !== undefined) process.env.VISION_PROVIDER = prevProvider
  if (prevKey !== undefined) process.env.VISION_API_KEY = prevKey
})

test('Pharmacist permissions: default false, unauthorized blocked (403), authorized allowed (200)', async () => {
  // Default on new pharmacist must be false
  const dbUnauth = await prisma.user.findUnique({ where: { id: unauthPharmacist.id }, select: { canVerifyMedicines: true } })
  assert.equal(dbUnauth?.canVerifyMedicines, false)

  // Unauthorized pharmacist & ORDER_STAFF get 403
  const r1 = await api('GET', '/admin/pending-medicines', { headers: headersFor(unauthPharmacist, 'STAFF', storeId) })
  assert.equal(r1.status, 403)
  const r2 = await api('GET', '/admin/safety/overview', { headers: headersFor(unauthPharmacist, 'STAFF', storeId) })
  assert.equal(r2.status, 403)
  const r3 = await api('GET', '/admin/pending-medicines', { headers: headersFor(orderStaff, 'STAFF', storeId) })
  assert.equal(r3.status, 403)

  // Authorized pharmacist & ADMIN get 200
  const r4 = await api('GET', '/admin/pending-medicines', { headers: headersFor(authPharmacist, 'STAFF', storeId) })
  assert.equal(r4.status, 200)
  const r5 = await api('GET', '/admin/pending-medicines', { headers: headersFor(adminUser, 'ADMIN') })
  assert.equal(r5.status, 200)
})

test('Workflows A, B, C, G: Unknown -> Pending -> Approve -> Canonical Medicine -> Exact/Uncertain Duplicate -> Unavailable Identification', async () => {
  const uniqueName = `WFUnknownMed${stamp}`
  const genericName = `WFGeneric${stamp}`

  // A: Unknown medicine -> PendingMedicine
  const scanA = await api('POST', '/catalog/scan/identify', {
    headers: headersFor(customerUser, 'CUSTOMER'),
    body: {
      scannedText: `Medicine: ${uniqueName}\nGeneric: ${genericName}\nStrength: 250mg\nForm: Tablet\nPack size: 10 tablets`,
      storeId,
    },
  })
  assert.equal(scanA.status, 200)
  assert.equal(scanA.body.matchStatus, 'pending_review')
  assert.ok(scanA.body.pendingMedicine?.id)
  const pendingIdA = String(scanA.body.pendingMedicine.id)
  createdPendingIds.push(pendingIdA)

  // B: Exact duplicate -> links to same PendingMedicine without creating a second record
  const scanB = await api('POST', '/catalog/scan/identify', {
    headers: headersFor(customerUser, 'CUSTOMER'),
    body: {
      scannedText: `Medicine: ${uniqueName}\nGeneric: ${genericName}\nStrength: 250mg\nForm: Tablet\nPack size: 10 tablets`,
      storeId,
    },
  })
  assert.equal(scanB.status, 200)
  assert.equal(scanB.body.pendingMedicine?.id, pendingIdA)

  // C: Uncertain duplicate (same generic + strength, different brand/name) -> flagged needs_review
  const scanC = await api('POST', '/catalog/scan/identify', {
    headers: headersFor(customerUser, 'CUSTOMER'),
    body: {
      scannedText: `Medicine: ${uniqueName}Alt\nGeneric: ${genericName}\nStrength: 250mg\nForm: Capsule\nPack size: 12 capsules`,
      storeId,
    },
  })
  assert.equal(scanC.status, 200)
  assert.equal(scanC.body.matchStatus, 'pending_review')
  const pendingIdC = String(scanC.body.pendingMedicine.id)
  assert.notEqual(pendingIdC, pendingIdA)
  createdPendingIds.push(pendingIdC)
  const rowC = await prisma.pendingMedicine.findUnique({ where: { id: pendingIdC } })
  assert.equal(rowC?.status, 'needs_review')
  assert.equal(rowC?.uncertainDuplicateOfId, pendingIdA)

  // A (cont): Authorized pharmacist approves A -> creates canonical Medicine (sellableCreated: false)
  const approveA = await api('POST', `/admin/pending-medicines/${pendingIdA}/decision`, {
    headers: headersFor(authPharmacist, 'STAFF', storeId),
    body: { action: 'approve', notes: 'Verified canonical medicine' },
  })
  assert.equal(approveA.status, 200)
  assert.equal(approveA.body.sellableCreated, false)
  const medIdA = String(approveA.body.medicineId)
  assert.ok(medIdA)
  createdMedicineIds.push(medIdA)

  // C (cont): Admin resolves uncertain duplicate C against canonical Medicine A
  const resolveC = await api('POST', `/admin/pending-medicines/${pendingIdC}/decision`, {
    headers: headersFor(adminUser, 'ADMIN'),
    body: { action: 'confirm_duplicate', medicineId: medIdA, notes: 'Same canonical medicine' },
  })
  assert.equal(resolveC.status, 200)
  const updatedC = await prisma.pendingMedicine.findUnique({ where: { id: pendingIdC } })
  assert.equal(updatedC?.status, 'linked')
  assert.equal(updatedC?.linkedMedicineId, medIdA)

  // G: Scanning the now-approved canonical medicine (with NO sellable Product) identifies it as unavailable for purchase and creates NO new PendingMedicine
  const scanG = await api('POST', '/catalog/scan/identify', {
    headers: headersFor(customerUser, 'CUSTOMER'),
    body: {
      scannedText: `Medicine: ${uniqueName}\nGeneric: ${genericName}\nStrength: 250mg\nForm: Tablet`,
      storeId,
    },
  })
  assert.equal(scanG.status, 200)
  assert.equal(scanG.body.matchStatus, 'exact')
  assert.equal(scanG.body.pendingMedicine, null)
  assert.equal(scanG.body.availability, null)
  assert.equal(scanG.body.exactMatch?.unavailableForPurchase, true)
})

test('Workflows D & E: Customer Report + Pharmacist Assistance + Notifications', async () => {
  // D: Customer submits wrong medicine info report
  const rep = await api('POST', '/medicine-reports', {
    headers: headersFor(customerUser, 'CUSTOMER'),
    body: {
      category: 'wrong_identity',
      description: `Incorrect strength shown on test scan ${stamp}`,
      productId: otcProductId,
    },
  })
  assert.equal(rep.status, 201)
  const reportId = String(rep.body.report.id)
  createdReportIds.push(reportId)

  // Unauthorized staff blocked from resolving report
  const repUnauth = await api('POST', `/admin/medicine-reports/${reportId}/decision`, {
    headers: headersFor(unauthPharmacist, 'STAFF', storeId),
    body: { action: 'resolve', notes: 'Should fail' },
  })
  assert.equal(repUnauth.status, 403)

  // Authorized pharmacist resolves report
  const repAuth = await api('POST', `/admin/medicine-reports/${reportId}/decision`, {
    headers: headersFor(authPharmacist, 'STAFF', storeId),
    body: { action: 'resolve', notes: 'Corrected strength in catalog' },
  })
  assert.equal(repAuth.status, 200)
  assert.equal(repAuth.body.item.status, 'resolved')

  // E: Customer requests pharmacist assistance
  const assist = await api('POST', '/scanner-assistance', {
    headers: headersFor(customerUser, 'CUSTOMER'),
    body: {
      question: `Is this safe with paracetamol? ${stamp}`,
      storeId,
      productId: otcProductId,
    },
  })
  assert.equal(assist.status, 201)
  const assistId = String(assist.body.request.id)
  createdAssistIds.push(assistId)

  // Authorized pharmacist responds/resolves -> CustomerNotification created
  const assistRes = await api('POST', `/admin/scanner-assistance/${assistId}/status`, {
    headers: headersFor(authPharmacist, 'STAFF', storeId),
    body: { status: 'resolved', notes: 'Reviewed by pharmacist' },
  })
  assert.equal(assistRes.status, 200)
  assert.equal(assistRes.body.item.status, 'resolved')

  const notifs = await prisma.customerNotification.findMany({
    where: { customerId: customerUser.id },
  })
  assert.ok(notifs.some((n) => n.type === 'scanner_report_status'))
  assert.ok(notifs.some((n) => n.type === 'scanner_assistance_status'))
})

test('Workflows F & H: Available OTC quote succeeds; Rx product without approved Rx is blocked', async () => {
  // H: Scan available OTC barcode
  const otcProduct = await prisma.product.findUnique({ where: { id: otcProductId } })
  const scanH = await api('POST', '/catalog/scan/barcode', {
    headers: headersFor(customerUser, 'CUSTOMER'),
    body: { code: otcProduct!.barcode, storeId },
  })
  assert.equal(scanH.status, 200)
  assert.equal(scanH.body.matchStatus, 'exact')
  assert.equal(scanH.body.availability?.selectedStore?.price, 120)
  assert.equal(scanH.body.availability?.selectedStore?.stock, 15)

  // H: Quote OTC order succeeds
  const quoteOtc = await api('POST', '/orders/quote', {
    headers: headersFor(customerUser, 'CUSTOMER'),
    body: {
      storeId,
      deliveryType: 'pickup',
      items: [{ productId: otcProductId, quantity: 1 }],
    },
  })
  assert.equal(quoteOtc.status, 200)
  assert.equal(quoteOtc.body.requiresPrescription, false)

  // F: Place Rx order without approved prescription is rejected
  const orderRxFail = await api('POST', '/orders', {
    headers: headersFor(customerUser, 'CUSTOMER'),
    body: {
      storeId,
      deliveryType: 'pickup',
      paymentMethod: 'cash_on_delivery',
      items: [{ productId: rxProductId, quantity: 1 }],
    },
  })
  assert.ok(orderRxFail.status === 400 || orderRxFail.status === 409)
})
