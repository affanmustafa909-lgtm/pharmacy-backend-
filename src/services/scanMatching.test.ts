import assert from 'node:assert/strict'
import test from 'node:test'
import {
  classifyProductMatch,
  isUncertainDuplicateFingerprint,
  pendingFingerprint,
} from './scanMatching.js'
import { extractMedicineFieldsFromOcr, missingExtractedFields } from './scanFields.js'
import { resetScanRateLimitForTests, scanAnalyzeRateLimit } from './scanRateLimit.js'
import type { Request, Response } from 'express'

const baseFields = {
  name: 'Yakapsule',
  brand: 'Hera',
  genericName: 'Paracetamol',
  strength: '500mg',
  dosageForm: 'tablet',
  manufacturer: 'Hera Labs',
  packSize: '20 tablets',
}

const baseCandidate = {
  id: 'p1',
  name: 'Yakapsule 500mg',
  brand: 'Hera',
  genericName: 'Paracetamol',
  strength: '500mg',
  unitLabel: '20 tablets',
  manufacturer: 'Hera Labs',
  packSize: '20 tablets',
}

test('barcode exact match is exact', () => {
  const result = classifyProductMatch({
    fields: baseFields,
    barcode: '8901001001020',
    candidate: baseCandidate,
    barcodeExact: true,
  })
  assert.equal(result.status, 'exact')
})

test('same identity with different strength is possible only', () => {
  const result = classifyProductMatch({
    fields: baseFields,
    candidate: { ...baseCandidate, strength: '250mg' },
  })
  assert.equal(result.status, 'possible')
  assert.match(result.label, /strength/i)
})

test('different dosage form is possible not exact', () => {
  const result = classifyProductMatch({
    fields: baseFields,
    candidate: { ...baseCandidate, unitLabel: '100ml syrup', packSize: '100ml syrup' },
  })
  assert.equal(result.status, 'possible')
})

test('different pack size is possible not exact', () => {
  const result = classifyProductMatch({
    fields: { ...baseFields, packSize: '10 tablets' },
    candidate: { ...baseCandidate, packSize: '20 tablets', unitLabel: '20 tablets' },
  })
  assert.equal(result.status, 'possible')
})

test('exact when identity strength form pack and manufacturer agree', () => {
  const result = classifyProductMatch({
    fields: baseFields,
    candidate: baseCandidate,
  })
  assert.equal(result.status, 'exact')
})

test('pending fingerprint prefers barcode', () => {
  assert.equal(
    pendingFingerprint({ barcode: '8901', fields: baseFields }),
    'barcode:8901',
  )
})

test('uncertain duplicate fingerprints share generic+strength but differ name', () => {
  const a = pendingFingerprint({
    fields: { ...baseFields, name: 'Yakapsule', packSize: '20 tablets' },
  })
  const b = pendingFingerprint({
    fields: { ...baseFields, name: 'Panadol', packSize: '10 tablets' },
  })
  assert.equal(isUncertainDuplicateFingerprint(a, b), true)
})

test('OCR field extraction does not invent missing manufacturer', () => {
  const fields = extractMedicineFieldsFromOcr('Medicine: Yakapsule\nStrength: 500 mg\n20 tablets')
  assert.match(fields.name, /Yakapsule/i)
  assert.equal(fields.manufacturer, '')
  assert.ok(missingExtractedFields(fields).includes('genericName') || fields.genericName === '')
})

test('scan rate limit returns 429 after max', async () => {
  resetScanRateLimitForTests()
  const limit = scanAnalyzeRateLimit({ windowMs: 60_000, max: 2 })
  const req = { ip: '127.0.0.1', user: { id: 'u1' } } as unknown as Request
  const res = {} as Response
  let hits = 0
  let status: number | null = null
  await new Promise<void>((resolve) => {
    limit(req, res, () => {
      hits += 1
      resolve()
    })
  })
  await new Promise<void>((resolve) => {
    limit(req, res, () => {
      hits += 1
      resolve()
    })
  })
  await new Promise<void>((resolve) => {
    limit(req, res, (err?: unknown) => {
      status = err && typeof err === 'object' && 'status' in err ? Number((err as { status: number }).status) : null
      resolve()
    })
  })
  assert.equal(hits, 2)
  assert.equal(status, 429)
})
