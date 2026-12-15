import {
  extractDosageForm,
  normalizeFormula,
  normalizeStrength,
} from './medicineAlternatives.js'
import type { ExtractedMedicineFields } from './scanFields.js'

/**
 * Match classification rules (documented thresholds — not arbitrary confidence scores):
 *
 * EXACT — all of the following that are known on BOTH sides must agree:
 *   1. Barcode / product id when present on scan
 *   2. Brand OR generic identity (normalized)
 *   3. Strength (normalized)
 *   4. Dosage form
 *   5. Manufacturer when present on both sides
 *   6. Pack size when present on both sides
 *
 * POSSIBLE — generic/brand identity overlaps but strength, form, pack, or manufacturer
 *   is missing or conflicts; customer must confirm. Never auto-confirmed.
 *
 * UNIDENTIFIED — no reliable catalog candidate.
 *
 * Different strengths, formulations, or pack sizes are never treated as exact substitutes.
 */

export type MatchStatus = 'exact' | 'possible' | 'unidentified'

export type CatalogMatchCandidate = {
  id: string
  name: string
  brand: string
  genericName: string
  strength: string
  unitLabel: string
  manufacturer?: string
  barcode?: string | null
  packSize?: string
}

export type MatchClassification = {
  status: MatchStatus
  label: string
  reasons: string[]
}

function normPack(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, ' ')
}

function identityOverlap(a: ExtractedMedicineFields, b: CatalogMatchCandidate) {
  const scanGeneric = normalizeFormula(a.genericName || a.name)
  const scanBrand = normalizeFormula(a.brand || '')
  const candGeneric = normalizeFormula(b.genericName || b.name)
  const candBrand = normalizeFormula(b.brand || '')
  if (scanGeneric && candGeneric && scanGeneric === candGeneric) return true
  if (scanBrand && candBrand && scanBrand === candBrand) return true
  if (scanGeneric && candBrand && scanGeneric === candBrand) return true
  if (a.name && normalizeFormula(a.name) === normalizeFormula(b.name)) return true
  return false
}

export function classifyProductMatch(input: {
  fields: ExtractedMedicineFields
  barcode?: string | null
  candidate: CatalogMatchCandidate
  /** When true, barcode alone proved identity via catalog lookup. */
  barcodeExact?: boolean
}): MatchClassification {
  if (input.barcodeExact) {
    return {
      status: 'exact',
      label: 'Exact match (barcode)',
      reasons: ['Barcode matched a catalog product'],
    }
  }

  const { fields, candidate } = input
  const reasons: string[] = []

  if (!identityOverlap(fields, candidate)) {
    return {
      status: 'unidentified',
      label: 'No identity match',
      reasons: ['Brand/generic/name did not overlap'],
    }
  }
  reasons.push('Brand or generic identity overlaps')

  const scanStrength = normalizeStrength(fields.strength)
  const candStrength = normalizeStrength(candidate.strength)
  const strengthKnown = Boolean(scanStrength && candStrength)
  const strengthOk = strengthKnown && scanStrength === candStrength
  if (strengthKnown && !strengthOk) {
    return {
      status: 'possible',
      label: 'Possible match (different strength)',
      reasons: [...reasons, 'Strength differs — not an exact substitute'],
    }
  }
  if (strengthOk) reasons.push('Strength matches')
  else reasons.push('Strength incomplete on one side')

  const scanForm = (fields.dosageForm || extractDosageForm(fields.packSize, fields.name)).toLowerCase()
  const candForm = extractDosageForm(candidate.unitLabel, candidate.name).toLowerCase()
  const formKnown = Boolean(scanForm && candForm)
  const formOk = formKnown && scanForm === candForm
  if (formKnown && !formOk) {
    return {
      status: 'possible',
      label: 'Possible match (different form)',
      reasons: [...reasons, 'Dosage form differs — not an exact substitute'],
    }
  }
  if (formOk) reasons.push('Dosage form matches')
  else reasons.push('Dosage form incomplete on one side')

  const scanMfr = normalizeFormula(fields.manufacturer)
  const candMfr = normalizeFormula(candidate.manufacturer || '')
  if (scanMfr && candMfr && scanMfr !== candMfr) {
    return {
      status: 'possible',
      label: 'Possible match (manufacturer differs)',
      reasons: [...reasons, 'Manufacturer differs'],
    }
  }
  if (scanMfr && candMfr) reasons.push('Manufacturer matches')

  const scanPack = normPack(fields.packSize)
  const candPack = normPack(candidate.packSize || candidate.unitLabel || '')
  if (scanPack && candPack && scanPack !== candPack) {
    return {
      status: 'possible',
      label: 'Possible match (pack size differs)',
      reasons: [...reasons, 'Pack size differs — separate sellable variant'],
    }
  }
  if (scanPack && candPack) reasons.push('Pack size matches')

  // Exact only when identity + strength + form are known and agree.
  if (strengthOk && formOk) {
    return {
      status: 'exact',
      label: 'Exact match',
      reasons,
    }
  }

  return {
    status: 'possible',
    label: 'Possible match (incomplete attributes)',
    reasons,
  }
}

/** Fingerprint for pending-medicine dedupe. Prefer barcode; else normalized identity attrs. */
export function pendingFingerprint(input: {
  barcode?: string | null
  fields: ExtractedMedicineFields
}) {
  const code = String(input.barcode ?? '').trim()
  if (code) return `barcode:${code.toLowerCase()}`
  const parts = [
    normalizeFormula(input.fields.name || input.fields.brand),
    normalizeFormula(input.fields.genericName),
    normalizeStrength(input.fields.strength),
    (input.fields.dosageForm || '').toLowerCase(),
    normPack(input.fields.packSize),
  ]
  const key = parts.filter(Boolean).join('|')
  return key ? `attrs:${key}` : ''
}

export function isUncertainDuplicateFingerprint(a: string, b: string) {
  if (!a || !b || a === b) return false
  if (a.startsWith('barcode:') || b.startsWith('barcode:')) return false
  // Same generic+strength but different name/pack → uncertain review candidate
  const pa = a.replace(/^attrs:/, '').split('|')
  const pb = b.replace(/^attrs:/, '').split('|')
  if (pa.length < 3 || pb.length < 3) return false
  return pa[1] === pb[1] && pa[2] === pb[2] && pa[1] !== '' && (pa[0] !== pb[0] || pa[3] !== pb[3])
}
