import type { Product, Store } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { mapCatalogProduct } from './catalogMap.js'
import { sellableStock } from './inventory.js'

export type MatchTier = 'exact' | 'same_strength' | 'same_form' | 'formula_only'

export type AlternativeProduct = ReturnType<typeof mapCatalogProduct> & {
  inStock: boolean
  outOfStock: boolean
  stock: number
  matchTier: MatchTier
  matchLabel: string
}

export type IdentifiedMedicine = {
  product: ReturnType<typeof mapCatalogProduct> & {
    inStock: boolean
    outOfStock: boolean
    stock: number
  }
  formulaVerified: boolean
  formula: string
  strength: string
  dosageForm: string
}

const SAFETY_NOTE =
  'Same-formula listings are based on the recorded active ingredient (generic name). They are not a clinical interchangeability claim. Confirm any substitution with a pharmacist or healthcare professional.'

export function normalizeFormula(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9.\s%-]/g, '')
}

export function normalizeStrength(value: string) {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/milligrams?/g, 'mg')
    .replace(/micrograms?/g, 'mcg')
}

/** Best-effort dosage form from unit label / pack text (tablet, capsule, syrup…). */
export function extractDosageForm(unitLabel: string, name = '') {
  const text = `${unitLabel} ${name}`.toLowerCase()
  const forms: { key: string; label: string }[] = [
    { key: 'tablet', label: 'tablet' },
    { key: 'tab', label: 'tablet' },
    { key: 'capsule', label: 'capsule' },
    { key: 'cap ', label: 'capsule' },
    { key: 'gumm', label: 'gummy' },
    { key: 'syrup', label: 'syrup' },
    { key: 'suspension', label: 'suspension' },
    { key: 'injection', label: 'injection' },
    { key: 'cream', label: 'cream' },
    { key: 'ointment', label: 'ointment' },
    { key: 'drop', label: 'drops' },
    { key: 'strip', label: 'strip' },
    { key: 'sachet', label: 'sachet' },
  ]
  for (const form of forms) {
    if (text.includes(form.key)) return form.label
  }
  return ''
}

export function tierForMatch(input: {
  baseStrength: string
  baseForm: string
  candidateStrength: string
  candidateForm: string
}): { tier: MatchTier; label: string } {
  const strengthMatch =
    Boolean(input.baseStrength) &&
    Boolean(input.candidateStrength) &&
    normalizeStrength(input.baseStrength) === normalizeStrength(input.candidateStrength)
  const formMatch =
    Boolean(input.baseForm) &&
    Boolean(input.candidateForm) &&
    input.baseForm === input.candidateForm

  if (strengthMatch && formMatch) {
    return { tier: 'exact', label: 'Same formula, strength & form' }
  }
  if (strengthMatch) {
    return { tier: 'same_strength', label: 'Same formula & strength (form differs)' }
  }
  if (formMatch) {
    return { tier: 'same_form', label: 'Same formula & form (strength differs)' }
  }
  return { tier: 'formula_only', label: 'Same formula only (strength/form differ)' }
}

/** Map well-known pack brands to recorded generic names. Never invents a product. */
const BRAND_TO_GENERIC: { brand: string; generic: string }[] = [
  { brand: 'panadol', generic: 'paracetamol' },
  { brand: 'calpol', generic: 'paracetamol' },
  { brand: 'tylenol', generic: 'paracetamol' },
  { brand: 'acetaminophen', generic: 'paracetamol' },
]

/** Prefer a catalog generic when the OCR hint is a known brand (e.g. Panadol → paracetamol). */
export function catalogQueryFromScanHint(hint: string) {
  const text = hint.trim()
  if (!text) return ''
  const lower = text.toLowerCase()
  const alias = BRAND_TO_GENERIC.find((item) => lower.includes(item.brand))
  return alias ? alias.generic : text
}

export function extractMedicineHintFromScan(text: string) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  for (const line of lines) {
    const medicine = line.match(/^(?:medicine|medication|drug)\s*[:\-]\s*(.+)$/i)
    if (medicine?.[1]) return medicine[1].trim()
  }
  for (const line of lines) {
    const rx = line.match(/\b(?:rx|take)\s*[:\-]?\s*(.+)$/i)
    if (rx?.[1]) return rx[1].trim()
  }
  // Fall back to first non-meta line
  const skip = /^(patient|prescriber|sig|doctor|dr\.|date|dob)\b/i
  const candidate = lines.find((line) => !skip.test(line))
  return candidate ?? text.trim().slice(0, 120)
}

async function mapWithStock(product: Product & { store?: Store | null }) {
  const stock = await sellableStock(product.id)
  const mapped = mapCatalogProduct({ ...product, stock })
  return {
    ...mapped,
    stock,
    inStock: stock > 0 && mapped.inStock,
    outOfStock: stock <= 0 || mapped.outOfStock,
  }
}

async function findProductByHint(input: {
  productId?: string
  query?: string
  storeId?: string
}) {
  if (input.productId) {
    const byId = await prisma.product.findFirst({
      where: {
        id: input.productId,
        held: false,
        onlineSale: true,
        published: true,
        ...(input.storeId ? { storeId: input.storeId } : {}),
      },
      include: { store: true },
    })
    if (byId) return byId
  }

  const q = (input.query ?? '').trim()
  if (!q) return null

  const contains = {
    OR: [
      { name: { contains: q, mode: 'insensitive' as const } },
      { genericName: { contains: q, mode: 'insensitive' as const } },
      { brand: { contains: q, mode: 'insensitive' as const } },
      { sku: { contains: q, mode: 'insensitive' as const } },
    ],
  }

  const scoped = await prisma.product.findFirst({
    where: {
      held: false,
      onlineSale: true,
      published: true,
      ...(input.storeId ? { storeId: input.storeId } : {}),
      ...contains,
    },
    include: { store: true },
    orderBy: { name: 'asc' },
  })
  if (scoped) return scoped

  return prisma.product.findFirst({
    where: {
      held: false,
      onlineSale: true,
      published: true,
      ...contains,
    },
    include: { store: true },
    orderBy: { name: 'asc' },
  })
}

export async function findMedicineAlternatives(input: {
  productId?: string
  query?: string
  scannedText?: string
  storeId?: string
  /** When true, only return exact strength+form matches in `exactAlternatives`. */
  preferExact?: boolean
}) {
  const rawHint =
    input.query?.trim() ||
    (input.scannedText ? extractMedicineHintFromScan(input.scannedText) : '') ||
    ''
  const hint = catalogQueryFromScanHint(rawHint)

  const identified = await findProductByHint({
    productId: input.productId,
    query: hint,
    storeId: input.storeId,
  })

  if (!identified) {
    return {
      identified: null as IdentifiedMedicine | null,
      alternatives: [] as AlternativeProduct[],
      exactAlternatives: [] as AlternativeProduct[],
      relatedAlternatives: [] as AlternativeProduct[],
      formulaVerified: false,
      message: hint
        ? `No medicine matched “${hint}”. Try another scan or search by name.`
        : 'No medicine could be identified from this scan.',
      safetyNote: SAFETY_NOTE,
      queryUsed: rawHint || hint,
    }
  }

  const formula = identified.genericName.trim()
  const formulaVerified = Boolean(formula)
  const strength = identified.strength.trim()
  const dosageForm = extractDosageForm(identified.unitLabel, identified.name)
  const identifiedMapped = await mapWithStock(identified)

  if (!formulaVerified) {
    return {
      identified: {
        product: identifiedMapped,
        formulaVerified: false,
        formula: '',
        strength,
        dosageForm,
      },
      alternatives: [] as AlternativeProduct[],
      exactAlternatives: [] as AlternativeProduct[],
      relatedAlternatives: [] as AlternativeProduct[],
      formulaVerified: false,
      message:
        'Active ingredient / formula is not recorded for this medicine, so alternatives could not be verified.',
      safetyNote: SAFETY_NOTE,
      queryUsed: rawHint || hint,
    }
  }

  const formulaKey = normalizeFormula(formula)
  const candidates = await prisma.product.findMany({
    where: {
      held: false,
      onlineSale: true,
      published: true,
      id: { not: identified.id },
      genericName: { not: '' },
      ...(input.storeId ? { storeId: input.storeId } : {}),
    },
    include: { store: true },
    orderBy: [{ name: 'asc' }],
    take: 200,
  })

  const sameFormula = candidates.filter(
    (item) => normalizeFormula(item.genericName) === formulaKey,
  )

  const ranked: AlternativeProduct[] = []
  for (const item of sameFormula) {
    // Skip identical catalog name+strength+form duplicates (same SKU mirrored) when comparing brands;
    // still allow different brand/name.
    const mapped = await mapWithStock(item)
    const candidateForm = extractDosageForm(item.unitLabel, item.name)
    const { tier, label } = tierForMatch({
      baseStrength: strength,
      baseForm: dosageForm,
      candidateStrength: item.strength,
      candidateForm,
    })
    ranked.push({
      ...mapped,
      matchTier: tier,
      matchLabel: label,
    })
  }

  const tierOrder: Record<MatchTier, number> = {
    exact: 0,
    same_strength: 1,
    same_form: 2,
    formula_only: 3,
  }

  ranked.sort((a, b) => {
    const tierDiff = tierOrder[a.matchTier] - tierOrder[b.matchTier]
    if (tierDiff !== 0) return tierDiff
    if (a.inStock !== b.inStock) return a.inStock ? -1 : 1
    return a.name.localeCompare(b.name)
  })

  // Prefer distinct brand/name pairs over exact store mirrors of the same listing.
  const deduped: AlternativeProduct[] = []
  const seen = new Set<string>()
  for (const item of ranked) {
    const key = `${normalizeFormula(item.name)}|${normalizeStrength(item.strength)}|${extractDosageForm(item.unitLabel, item.name)}|${normalizeFormula(item.brand)}`
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(item)
  }

  const exactAlternatives = deduped.filter((item) => item.matchTier === 'exact')
  const relatedAlternatives = deduped.filter((item) => item.matchTier !== 'exact')
  const alternatives = input.preferExact ? exactAlternatives : deduped

  let message = ''
  if (deduped.length === 0) {
    message = `No other medicines with the same active ingredient (${formula}) were found${
      input.storeId ? ' at this pharmacy' : ''
    }.`
  } else if (exactAlternatives.length === 0) {
    message = `Found same-ingredient options, but none match both strength (${strength || 'n/a'}) and dosage form (${
      dosageForm || 'n/a'
    }). Review related results carefully.`
  }

  return {
    identified: {
      product: identifiedMapped,
      formulaVerified: true,
      formula,
      strength,
      dosageForm,
    },
    alternatives,
    exactAlternatives,
    relatedAlternatives,
    formulaVerified: true,
    message,
    safetyNote: SAFETY_NOTE,
    queryUsed: rawHint || identified.name,
  }
}
