import assert from 'node:assert/strict'
import test, { after } from 'node:test'
import { prisma } from '../lib/prisma.js'
import { resolveOcrIdentifyScan } from './scanOrchestrator.js'
import {
  createGeminiVisionProvider,
  resolveVisionProvider,
  visionCapabilityStatus,
  type GeminiGenerateContentClient,
} from './visionProvider.js'

const SAMPLE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

const createdPendingIds: string[] = []

after(async () => {
  if (createdPendingIds.length) {
    await prisma.pendingMedicine.deleteMany({ where: { id: { in: createdPendingIds } } })
  }
  await prisma.$disconnect()
})

test('1-2. Gemini Vision parses structured medicine JSON and preserves null/missing fields without inventing', async () => {
  const mockClient: GeminiGenerateContentClient = {
    async generateContent() {
      return {
        text: JSON.stringify({
          text: 'Panadol 500mg Tablets GSK 20 tablets',
          name: 'Panadol',
          brand: 'GSK',
          genericName: null,
          strength: '500mg',
          dosageForm: 'Tablet',
          manufacturer: 'GlaxoSmithKline',
          packSize: '20 tablets',
          expiryDate: '12/2027',
          batchNumber: 'BN-402',
          barcode: null,
          confidenceLevel: 'high',
          confidenceScore: 0.93,
          uncertainFields: ['genericName', 'barcode'],
          uncertaintyReason: 'Generic name and barcode are not visible on front face.',
        }),
      }
    },
  }

  const provider = createGeminiVisionProvider('mock-test-key', { client: mockClient })
  const res = await provider.recognizeLabel({ imageBuffer: SAMPLE_PNG, mimeType: 'image/png' })
  assert.equal(res.ok, true)
  assert.equal(res.provider, 'gemini')
  assert.equal(res.fields.name, 'Panadol')
  assert.equal(res.fields.genericName, '')
  assert.equal(res.fields.strength, '500mg')
  assert.equal(res.fields.dosageForm, 'Tablet')
  assert.equal(res.expiryDate, '12/2027')
  assert.equal(res.batchNumber, 'BN-402')
  assert.equal(res.barcode, null)
  assert.equal(res.confidenceLevel, 'high')
  assert.deepEqual(res.uncertainFields, ['genericName', 'barcode'])
})

test('3. Gemini Vision classifies low-confidence output honestly', async () => {
  const mockClient: GeminiGenerateContentClient = {
    async generateContent() {
      return {
        text: JSON.stringify({
          text: '',
          name: null,
          confidenceLevel: 'low',
          confidenceScore: 0.22,
          uncertainFields: ['name', 'strength', 'genericName'],
          uncertaintyReason: 'Image is too blurry to read medicine packaging.',
        }),
      }
    },
  }
  const provider = createGeminiVisionProvider('mock-test-key', { client: mockClient })
  const res = await provider.recognizeLabel({ imageBuffer: SAMPLE_PNG, mimeType: 'image/png' })
  assert.equal(res.ok, true)
  assert.equal(res.confidenceLevel, 'low')
  assert.equal(res.fields.name, '')
})

test('4-8. Gemini Vision handles invalid JSON, empty response, timeout, invalid key, rate-limit, and unsupported image', async () => {
  // Invalid JSON
  const badJson = createGeminiVisionProvider('mock-test-key', {
    client: { async generateContent() { return { text: 'not json {' } } },
  })
  assert.equal((await badJson.recognizeLabel({ imageBuffer: SAMPLE_PNG, mimeType: 'image/png' })).errorCode, 'invalid_response')

  // Empty response
  const emptyRes = createGeminiVisionProvider('mock-test-key', {
    client: { async generateContent() { return { text: '' } } },
  })
  assert.equal((await emptyRes.recognizeLabel({ imageBuffer: SAMPLE_PNG, mimeType: 'image/png' })).errorCode, 'empty_response')

  // Timeout
  const slow = createGeminiVisionProvider('mock-test-key', {
    timeoutMs: 30,
    retryDelayMs: 5,
    client: {
      async generateContent() {
        await new Promise((r) => setTimeout(r, 120))
        return { text: '{}' }
      },
    },
  })
  assert.equal((await slow.recognizeLabel({ imageBuffer: SAMPLE_PNG, mimeType: 'image/png' })).errorCode, 'timeout')

  // Invalid API key (must not leak key in message)
  const badKey = createGeminiVisionProvider('SECRET_KEY_VALUE_DO_NOT_LEAK', {
    client: {
      async generateContent() {
        const err = new Error('API_KEY_INVALID') as Error & { status?: number }
        err.status = 401
        throw err
      },
    },
  })
  const keyRes = await badKey.recognizeLabel({ imageBuffer: SAMPLE_PNG, mimeType: 'image/png' })
  assert.equal(keyRes.errorCode, 'invalid_api_key')
  assert.equal(keyRes.errorMessage?.includes('SECRET_KEY_VALUE_DO_NOT_LEAK'), false)

  // Rate limit with controlled retry
  let attempts = 0
  const rateLimited = createGeminiVisionProvider('mock-test-key', {
    retryDelayMs: 5,
    client: {
      async generateContent() {
        attempts += 1
        const err = new Error('Too many requests') as Error & { status?: number }
        err.status = 429
        throw err
      },
    },
  })
  const rlRes = await rateLimited.recognizeLabel({ imageBuffer: SAMPLE_PNG, mimeType: 'image/png' })
  assert.equal(rlRes.errorCode, 'rate_limited')
  assert.equal(attempts, 2)

  // Unsupported image
  const unsup = await rateLimited.recognizeLabel({ imageBuffer: Buffer.from('abc'), mimeType: 'application/pdf' })
  assert.equal(unsup.errorCode, 'unsupported_image')
})

test('9-13. Workflow integration: low confidence skips pending, high confidence creates pending, exact/uncertain duplicates work, pharmacist verification mandatory, unavailable fallback safe', async () => {
  const stamp = Date.now()

  // Low-confidence AI must NOT create PendingMedicine
  const lowRes = await resolveOcrIdentifyScan({
    method: 'vision',
    scannedText: '',
    aiResult: {
      ok: true,
      provider: 'gemini',
      model: 'gemini-3.6-flash',
      text: '',
      fields: {},
      expiryDate: null,
      batchNumber: null,
      barcode: null,
      confidenceLevel: 'low',
      confidenceScore: 0.2,
      uncertainFields: ['name'],
      uncertaintyReason: 'Blurry label',
    },
  })
  assert.equal(lowRes.matchStatus, 'unidentified')
  assert.equal(lowRes.pendingMedicine, null)
  assert.equal(lowRes.needsAssistanceRecommended, true)

  // High-confidence new medicine creates PendingMedicine (verified: false)
  const newName = `GeminiNewMed${stamp}`
  const newGeneric = `GeminiGeneric${stamp}`
  const highRes = await resolveOcrIdentifyScan({
    method: 'vision',
    scannedText: `Medicine: ${newName}\nGeneric: ${newGeneric}\nStrength: 500mg`,
    aiResult: {
      ok: true,
      provider: 'gemini',
      model: 'gemini-3.6-flash',
      text: `${newName} ${newGeneric} 500mg`,
      fields: { name: newName, genericName: newGeneric, strength: '500mg', dosageForm: 'Tablet', packSize: '10 tablets' },
      expiryDate: '12/2027',
      batchNumber: 'B1',
      barcode: null,
      confidenceLevel: 'high',
      confidenceScore: 0.92,
      uncertainFields: [],
      uncertaintyReason: '',
    },
  })
  assert.equal(highRes.matchStatus, 'pending_review')
  assert.ok(highRes.pendingMedicine?.id)
  assert.equal(highRes.pendingMedicine?.verified, false)
  const p1 = highRes.pendingMedicine!.id
  createdPendingIds.push(p1)

  // Exact duplicate links to same pending record
  const dupRes = await resolveOcrIdentifyScan({
    method: 'vision',
    scannedText: `Medicine: ${newName}\nGeneric: ${newGeneric}\nStrength: 500mg`,
    aiResult: {
      ok: true,
      provider: 'gemini',
      model: 'gemini-3.6-flash',
      text: `${newName} ${newGeneric} 500mg`,
      fields: { name: newName, genericName: newGeneric, strength: '500mg', dosageForm: 'Tablet', packSize: '10 tablets' },
      expiryDate: null,
      batchNumber: null,
      barcode: null,
      confidenceLevel: 'high',
      confidenceScore: 0.9,
      uncertainFields: [],
      uncertaintyReason: '',
    },
  })
  assert.equal(dupRes.pendingMedicine?.id, p1)

  // Uncertain duplicate (same generic + strength, different name/form) flags needs_review
  const uncertRes = await resolveOcrIdentifyScan({
    method: 'vision',
    scannedText: `Medicine: ${newName}Alt\nGeneric: ${newGeneric}\nStrength: 500mg`,
    aiResult: {
      ok: true,
      provider: 'gemini',
      model: 'gemini-3.6-flash',
      text: `${newName}Alt ${newGeneric} 500mg`,
      fields: { name: `${newName}Alt`, genericName: newGeneric, strength: '500mg', dosageForm: 'Capsule', packSize: '12 capsules' },
      expiryDate: null,
      batchNumber: null,
      barcode: null,
      confidenceLevel: 'medium',
      confidenceScore: 0.65,
      uncertainFields: ['dosageForm'],
      uncertaintyReason: 'Form partially obscured',
    },
  })
  assert.ok(uncertRes.pendingMedicine?.id)
  assert.notEqual(uncertRes.pendingMedicine?.id, p1)
  assert.equal(uncertRes.pendingMedicine?.status, 'needs_review')
  createdPendingIds.push(uncertRes.pendingMedicine!.id)

  // Scanner remains safe when Gemini is unavailable
  const prevKey = process.env.GEMINI_API_KEY
  delete process.env.GEMINI_API_KEY
  assert.equal(resolveVisionProvider(), null)
  assert.equal(visionCapabilityStatus().visionAvailable, false)
  if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey
})
