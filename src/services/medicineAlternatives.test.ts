import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  catalogQueryFromScanHint,
  extractDosageForm,
  extractMedicineHintFromScan,
  normalizeFormula,
  normalizeStrength,
  tierForMatch,
} from './medicineAlternatives.js'

describe('medicineAlternatives helpers', () => {
  it('extracts medicine name from prescription scan text', () => {
    const hint = extractMedicineHintFromScan(
      'Patient: Michael Johnson\nMedicine: Yakapsule 500mg\nSig: 1 tablet up to 3 times daily\nPrescriber: Dr. Helen Cho',
    )
    assert.equal(hint, 'Yakapsule 500mg')
  })

  it('normalizes formula and strength for matching', () => {
    assert.equal(normalizeFormula('  ParaCetamol  '), 'paracetamol')
    assert.equal(normalizeStrength('500 mg'), '500mg')
    assert.equal(normalizeStrength('500 milligrams'), '500mg')
  })

  it('extracts dosage form from unit labels', () => {
    assert.equal(extractDosageForm('20 tablets'), 'tablet')
    assert.equal(extractDosageForm('60 capsules'), 'capsule')
    assert.equal(extractDosageForm('60 gummies'), 'gummy')
    assert.equal(extractDosageForm('100 ml syrup', 'Cough Syrup'), 'syrup')
  })

  it('extracts Panadol-like pack text without substituting demo names', () => {
    const hint = extractMedicineHintFromScan('PANADOL\nParacetamol 500mg Tablets\nGSK')
    assert.equal(hint.toLowerCase().includes('yakapsule'), false)
    assert.equal(hint.toLowerCase().includes('michael'), false)
    assert.equal(catalogQueryFromScanHint(hint), 'paracetamol')
  })

  it('does not invent a medicine from unrelated text', () => {
    const hint = extractMedicineHintFromScan('Pharmacy invoice #8841\nTotal due $12.00')
    assert.equal(hint.toLowerCase().includes('yakapsule'), false)
    assert.equal(catalogQueryFromScanHint(hint), hint)
  })

  it('returns empty catalog query for blank OCR', () => {
    assert.equal(catalogQueryFromScanHint(''), '')
    assert.equal(extractMedicineHintFromScan('   \n  '), '')
  })

  it('ranks exact strength+form above formula-only', () => {
    assert.equal(
      tierForMatch({
        baseStrength: '500mg',
        baseForm: 'tablet',
        candidateStrength: '500mg',
        candidateForm: 'tablet',
      }).tier,
      'exact',
    )
    assert.equal(
      tierForMatch({
        baseStrength: '500mg',
        baseForm: 'tablet',
        candidateStrength: '250mg',
        candidateForm: 'tablet',
      }).tier,
      'same_form',
    )
    assert.equal(
      tierForMatch({
        baseStrength: '500mg',
        baseForm: 'tablet',
        candidateStrength: '500mg',
        candidateForm: 'capsule',
      }).tier,
      'same_strength',
    )
    assert.equal(
      tierForMatch({
        baseStrength: '500mg',
        baseForm: 'tablet',
        candidateStrength: '250mg',
        candidateForm: 'syrup',
      }).tier,
      'formula_only',
    )
  })
})
