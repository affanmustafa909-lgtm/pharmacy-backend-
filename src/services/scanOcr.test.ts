import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { cleanOcrText } from './scanOcr.js'
import { extractMedicineHintFromScan } from './medicineAlternatives.js'

describe('scanOcr text cleanup', () => {
  it('preserves medicine lines and strips empty noise', () => {
    const cleaned = cleanOcrText('Patient: Ada\n\n  Medicine: Yakapsule 500mg  \n\nSig: 1 tablet')
    assert.equal(cleaned.includes('Medicine: Yakapsule 500mg'), true)
    assert.equal(extractMedicineHintFromScan(cleaned), 'Yakapsule 500mg')
  })

  it('returns empty string for blank OCR output', () => {
    assert.equal(cleanOcrText('   \n\n  '), '')
  })

  it('does not inject demo prescription fields into OCR text', () => {
    const cleaned = cleanOcrText('PANADOL Extra\n500 mg')
    assert.equal(cleaned.includes('Michael Johnson'), false)
    assert.equal(cleaned.includes('Yakapsule'), false)
    assert.equal(cleaned.includes('Helen Cho'), false)
    assert.equal(cleaned.includes('PANADOL Extra'), true)
  })
})
