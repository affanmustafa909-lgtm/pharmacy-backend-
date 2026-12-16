import { extractDosageForm, normalizeStrength } from './medicineAlternatives.js'

export type ExtractedMedicineFields = {
  name: string
  brand: string
  genericName: string
  strength: string
  dosageForm: string
  manufacturer: string
  packSize: string
}

const EMPTY: ExtractedMedicineFields = {
  name: '',
  brand: '',
  genericName: '',
  strength: '',
  dosageForm: '',
  manufacturer: '',
  packSize: '',
}

function labeled(text: string, keys: string[]) {
  for (const key of keys) {
    const re = new RegExp(`(?:^|\\n)\\s*${key}\\s*[:\\-]\\s*(.+)`, 'i')
    const match = text.match(re)
    if (match?.[1]) return match[1].trim().split(/\n/)[0].trim()
  }
  return ''
}

/** Pull structured fields from OCR text only when labels/patterns are present. Never invents. */
export function extractMedicineFieldsFromOcr(text: string): ExtractedMedicineFields {
  const raw = text.trim()
  if (!raw) return { ...EMPTY }

  const name =
    labeled(raw, ['medicine', 'medication', 'drug', 'product', 'name']) ||
    ''
  const brand = labeled(raw, ['brand', 'trade name', 'tradename'])
  const genericName = labeled(raw, ['generic', 'generic name', 'composition', 'active ingredient'])
  const manufacturer = labeled(raw, ['manufacturer', 'mfr', 'manufactured by', 'company'])
  const packSize =
    labeled(raw, ['pack size', 'pack', 'net contents', 'contents']) ||
    (raw.match(/\b(\d+\s*(?:tablets?|capsules?|ml|g|strips?|sachets?))\b/i)?.[1] ?? '')

  let strength = labeled(raw, ['strength', 'potency'])
  if (!strength) {
    const mg = raw.match(/\b(\d+(?:\.\d+)?\s*(?:mg|mcg|g|ml)(?:\s*\/\s*\d+(?:\.\d+)?\s*ml)?)\b/i)
    strength = mg?.[1]?.trim() ?? ''
  }

  const dosageForm =
    labeled(raw, ['form', 'dosage form', 'pharmaceutical form']) ||
    extractDosageForm(packSize || raw, name)

  // First non-meta line as name only when no labeled name and line looks like a product title.
  let resolvedName = name
  if (!resolvedName) {
    const skip = /^(patient|prescriber|sig|doctor|dr\.|date|dob|batch|exp|mfg|manufactur)/i
    const line = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length >= 3 && !skip.test(l) && !/^\d+$/.test(l))
    if (line && !/total|invoice|pharmacy/i.test(line)) resolvedName = line.slice(0, 120)
  }

  return {
    name: resolvedName,
    brand,
    genericName,
    strength: strength ? normalizeStrength(strength) || strength : '',
    dosageForm,
    manufacturer,
    packSize: packSize.trim(),
  }
}

export function missingExtractedFields(fields: ExtractedMedicineFields) {
  const required: (keyof ExtractedMedicineFields)[] = [
    'name',
    'genericName',
    'strength',
    'dosageForm',
    'packSize',
  ]
  return required.filter((key) => !fields[key]?.trim())
}
