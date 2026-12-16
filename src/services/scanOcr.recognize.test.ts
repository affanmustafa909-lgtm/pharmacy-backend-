import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { cleanOcrText, recognizeImageText, terminateOcrWorker } from './scanOcr.js'

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../test/fixtures/ocr-yakapsule.png',
)

test('cleanOcrText preserves medicine lines', () => {
  const cleaned = cleanOcrText('  Yakapsule   500mg \n\n Take 1 tablet ')
  assert.match(cleaned, /Yakapsule/)
  assert.match(cleaned, /Take 1 tablet/)
})

test('recognizeImageText returns empty for blank image without inventing medicine names', async () => {
  // 1x1 transparent PNG
  const blank = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  const ocr = await recognizeImageText({ buffer: blank })
  assert.equal(ocr.text, '')
  assert.equal(ocr.medicineHint, '')
})

test('recognizeImageText extracts Yakapsule from real fixture (no invented OCR)', async () => {
  assert.ok(fs.existsSync(fixturePath), `missing OCR fixture at ${fixturePath}`)
  const ocr = await recognizeImageText({ buffer: fs.readFileSync(fixturePath) })
  assert.match(ocr.text, /Yakapsule/i)
  assert.match(ocr.text, /500/)
  assert.ok(ocr.medicineHint.length > 0)
  assert.ok(typeof ocr.confidence === 'number' || ocr.confidence === null)
})

test('terminateOcrWorker releases the shared worker so the process can exit', async () => {
  await terminateOcrWorker()
})
