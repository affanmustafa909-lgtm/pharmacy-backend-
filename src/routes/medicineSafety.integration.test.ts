import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { checkCustomerAllergies, checkDrugInteractions, interactionPairKey } from '../services/medicineSafety.js'

const app = createApp()
const stamp = Date.now()
const createdUserIds: string[] = []
const createdMedicineIds: string[] = []
const createdAllergyIds: string[] = []
const createdMedicationIds: string[] = []
const createdInteractionIds: string[] = []
const createdMonographIds: string[] = []

let customerA: { id: string; email: string; name: string }
let customerB: { id: string; email: string; name: string }
let admin: { id: string; email: string; name: string }
let staffNoRx: { id: string; email: string; name: string }
let medicineAId = ''
let medicineBId = ''
let baseUrl = ''
let server: http.Server

function authHeader(user: { id: string; email: string; name: string }, role: 'CUSTOMER' | 'ADMIN' | 'STAFF') {
  const token = signToken({
    id: user.id,
    email: user.email,
    name: user.name,
    role,
    storeId: null,
  })
  return { Authorization: `Bearer ${token}` }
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
  const payload = text ? JSON.parse(text) : null
  return { status: response.status, body: payload }
}

before(async () => {
  const passwordHash = await hashPassword('SafetyTest123!')
  customerA = await prisma.user.create({
    data: {
      email: `safety-a-${stamp}@hera.test`,
      name: 'Safety Customer A',
      passwordHash,
      familyMembers: {
        create: { displayName: 'Safety Customer A', relationship: 'self', isSelf: true },
      },
role: 'CUSTOMER',
      allergies: 'Legacy Penicillin note',
    },
  })
  customerB = await prisma.user.create({
    data: {
      email: `safety-b-${stamp}@hera.test`,
      name: 'Safety Customer B',
      passwordHash,
      familyMembers: {
        create: { displayName: 'Safety Customer B', relationship: 'self', isSelf: true },
      },
role: 'CUSTOMER',
    },
  })
  admin = await prisma.user.create({
    data: {
      email: `safety-admin-${stamp}@hera.test`,
      name: 'Safety Admin',
      passwordHash,
      role: 'ADMIN',
      deskRole: 'OWNER',
    },
  })
  staffNoRx = await prisma.user.create({
    data: {
      email: `safety-staff-${stamp}@hera.test`,
      name: 'Order Staff',
      passwordHash,
      role: 'STAFF',
      deskRole: 'ORDER_STAFF',
    },
  })
  createdUserIds.push(customerA.id, customerB.id, admin.id, staffNoRx.id)

  const medA = await prisma.medicine.create({
    data: {
      canonicalName: `Safety Para ${stamp}`,
      genericName: 'Paracetamol',
      brand: 'HeraPara',
      strength: '500mg',
      dosageForm: 'tablet',
    },
  })
  const medB = await prisma.medicine.create({
    data: {
      canonicalName: `Safety Warfarin ${stamp}`,
      genericName: 'Warfarin',
      brand: 'HeraWarf',
      strength: '5mg',
      dosageForm: 'tablet',
    },
  })
  medicineAId = medA.id
  medicineBId = medB.id
  createdMedicineIds.push(medA.id, medB.id)

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${address.port}`
})

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
  await prisma.customerAllergy.deleteMany({ where: { customerId: { in: createdUserIds } } })
  await prisma.customerMedication.deleteMany({ where: { customerId: { in: createdUserIds } } })
  await prisma.drugInteraction.deleteMany({ where: { id: { in: createdInteractionIds } } })
  await prisma.medicineMonograph.deleteMany({ where: { id: { in: createdMonographIds } } })
  await prisma.medicineMonograph.deleteMany({ where: { medicineId: { in: createdMedicineIds } } })
  await prisma.drugInteraction.deleteMany({
    where: {
      OR: [{ medicineAId: { in: createdMedicineIds } }, { medicineBId: { in: createdMedicineIds } }],
    },
  })
  await prisma.medicine.deleteMany({ where: { id: { in: createdMedicineIds } } })
  await prisma.auditLog.deleteMany({ where: { actorId: { in: createdUserIds } } })
  await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  void createdAllergyIds
  void createdMedicationIds
})

test('allergy CRUD is customer-owned', async () => {
  const created = await api('POST', '/safety/allergies', {
    headers: authHeader(customerA, 'CUSTOMER'),
    body: {
      enteredName: 'Penicillin',
      genericName: 'Penicillin',
      reaction: 'Rash',
      medicineId: medicineAId,
    },
  })
  assert.equal(created.status, 201)
  const allergyId = created.body.item.id as string
  createdAllergyIds.push(allergyId)

  const listA = await api('GET', '/safety/allergies', { headers: authHeader(customerA, 'CUSTOMER') })
  assert.equal(listA.status, 200)
  assert.ok(listA.body.items.some((item: { id: string }) => item.id === allergyId))
  assert.equal(listA.body.legacyFreeText, 'Legacy Penicillin note')

  const listB = await api('GET', '/safety/allergies', { headers: authHeader(customerB, 'CUSTOMER') })
  assert.equal(listB.status, 200)
  assert.ok(!listB.body.items.some((item: { id: string }) => item.id === allergyId))

  const stolen = await api('PATCH', `/safety/allergies/${allergyId}`, {
    headers: authHeader(customerB, 'CUSTOMER'),
    body: { reaction: 'Hijack' },
  })
  assert.equal(stolen.status, 404)

  const deleted = await api('DELETE', `/safety/allergies/${allergyId}`, {
    headers: authHeader(customerA, 'CUSTOMER'),
  })
  assert.equal(deleted.status, 204)
})

test('ingredient-level allergy matching and incomplete info', async () => {
  const allergy = await prisma.customerAllergy.create({
    data: {
      customerId: customerA.id,
      enteredName: 'Paracetamol allergy',
      genericName: 'Paracetamol',
      matchStatus: 'matched',
      medicineId: medicineAId,
      reaction: 'Swelling',
    },
  })
  createdAllergyIds.push(allergy.id)

  const known = await checkCustomerAllergies({
    customerId: customerA.id,
    medicineId: medicineBId,
    genericName: 'Paracetamol',
    activeIngredients: 'Paracetamol',
    name: 'Other brand',
  })
  assert.equal(known.status, 'known_match')
  assert.equal(known.escalateToPharmacist, true)

  const brandHit = await checkCustomerAllergies({
    customerId: customerA.id,
    name: 'Paracetamol allergy',
    brand: 'Paracetamol allergy',
  })
  assert.ok(['possible_match', 'known_match', 'insufficient_ingredient_info'].includes(brandHit.status))

  const incomplete = await checkCustomerAllergies({
    customerId: customerA.id,
    name: 'Mystery pack',
  })
  assert.equal(incomplete.status, 'insufficient_ingredient_info')

  const noMatch = await checkCustomerAllergies({
    customerId: customerA.id,
    genericName: 'Warfarin',
    activeIngredients: 'Warfarin',
    name: 'HeraWarf',
  })
  assert.equal(noMatch.status, 'no_known_match')
  assert.match(noMatch.message, /does not mean/i)
})

test('interaction pair matching, severity, unknown data, multi-medicine', async () => {
  const pairKey = interactionPairKey('Warfarin', 'Aspirin')
  const row = await prisma.drugInteraction.create({
    data: {
      pairKey,
      ingredientA: 'Warfarin',
      ingredientB: 'Aspirin',
      severity: 'major',
      summary: 'Bleeding risk increase',
      concern: 'May increase bleeding',
      nextStep: 'Talk to a pharmacist before combining these medicines.',
      sourceName: 'Test monograph',
      sourceReference: 'test-ref-1',
      verificationStatus: 'verified',
      lastVerifiedAt: new Date(),
      reviewerId: admin.id,
    },
  })
  createdInteractionIds.push(row.id)

  const found = await checkDrugInteractions({
    items: [
      { genericName: 'Warfarin', activeIngredients: 'Warfarin', name: 'W' },
      { genericName: 'Aspirin', activeIngredients: 'Aspirin', name: 'A' },
    ],
  })
  assert.equal(found.status, 'found')
  assert.ok(found.interactions.some((item) => item.severity === 'major'))

  const multi = await checkDrugInteractions({
    items: [
      { genericName: 'Warfarin', activeIngredients: 'Warfarin' },
      { genericName: 'Aspirin', activeIngredients: 'Aspirin' },
      { genericName: 'Paracetamol', activeIngredients: 'Paracetamol' },
    ],
  })
  assert.equal(multi.status, 'found')

  const unknown = await checkDrugInteractions({
    items: [
      { genericName: 'Paracetamol', activeIngredients: 'Paracetamol' },
      { genericName: 'Ibuprofen', activeIngredients: 'Ibuprofen' },
    ],
  })
  assert.equal(unknown.status, 'no_verified_record')
  assert.match(unknown.message, /does not mean/i)

  const incomplete = await checkDrugInteractions({
    items: [{ name: 'Unknown A' }, { name: 'Unknown B' }],
  })
  assert.equal(incomplete.status, 'insufficient_ingredient_info')
})

test('admin/pharmacist can verify monograph; ordinary staff cannot; customer cannot', async () => {
  const deniedStaff = await api('GET', '/admin/safety/overview', {
    headers: authHeader(staffNoRx, 'STAFF'),
  })
  assert.equal(deniedStaff.status, 403)

  const deniedCustomer = await api('GET', '/admin/safety/overview', {
    headers: authHeader(customerA, 'CUSTOMER'),
  })
  assert.equal(deniedCustomer.status, 403)

  const save = await api('PUT', `/admin/safety/monographs/${medicineAId}`, {
    headers: authHeader(admin, 'ADMIN'),
    body: {
      genericName: 'Paracetamol',
      brandNames: 'HeraPara',
      activeIngredients: 'Paracetamol',
      indications: 'Pain and fever',
      commonSideEffects: 'Nausea',
      seriousWarnings: 'Liver risk with overdose',
      precautions: 'Do not exceed labeled dose',
      sourceName: 'Test formulary',
      sourceReference: 'TF-1',
      verificationStatus: 'verified',
    },
  })
  assert.equal(save.status, 200)
  assert.equal(save.body.monograph.verificationStatus, 'verified')
  createdMonographIds.push(save.body.monograph.id)

  const customerMono = await api('GET', `/safety/monograph/${medicineAId}`, {
    headers: authHeader(customerA, 'CUSTOMER'),
  })
  assert.equal(customerMono.status, 200)
  assert.equal(customerMono.body.verificationStatus, 'verified')

  const audits = await api('GET', '/admin/safety/audit?limit=20', {
    headers: authHeader(admin, 'ADMIN'),
  })
  assert.equal(audits.status, 200)
  assert.ok(audits.body.items.some((item: { action: string }) => item.action.includes('medicine_monograph')))
})

test('customer medication list CRUD and safety check endpoint', async () => {
  const created = await api('POST', '/safety/medications', {
    headers: authHeader(customerA, 'CUSTOMER'),
    body: {
      enteredName: 'Warfarin 5mg',
      genericName: 'Warfarin',
      medicineId: medicineBId,
    },
  })
  assert.equal(created.status, 201)
  createdMedicationIds.push(created.body.item.id)

  const check = await api('POST', '/safety/check', {
    headers: authHeader(customerA, 'CUSTOMER'),
    body: {
      medicineId: medicineAId,
      genericName: 'Aspirin',
      activeIngredients: 'Aspirin',
      name: 'Aspirin test',
      medicationIds: [created.body.item.id],
    },
  })
  assert.equal(check.status, 200)
  assert.ok(check.body.allergy)
  assert.ok(check.body.interactions)
  assert.ok(check.body.disclaimer)

  const removed = await api('DELETE', `/safety/medications/${created.body.item.id}`, {
    headers: authHeader(customerA, 'CUSTOMER'),
  })
  assert.equal(removed.status, 204)
})
