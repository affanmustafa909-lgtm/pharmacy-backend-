import type { InteractionSeverity, SafetyVerificationStatus } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { normalizeFormula } from './medicineAlternatives.js'
import { writeAudit } from './permissions.js'

export type AllergyCheckStatus =
  | 'known_match'
  | 'possible_match'
  | 'insufficient_ingredient_info'
  | 'no_known_match'

export type InteractionCheckStatus =
  | 'found'
  | 'no_verified_record'
  | 'insufficient_ingredient_info'
  | 'unavailable'

export function interactionPairKey(a: string, b: string) {
  const left = normalizeFormula(a)
  const right = normalizeFormula(b)
  return [left, right].filter(Boolean).sort().join('::')
}

export function resolveIngredientLabels(input: {
  genericName?: string | null
  activeIngredients?: string | null
  name?: string | null
  brand?: string | null
}) {
  const parts = [
    input.genericName,
    input.activeIngredients,
  ]
    .flatMap((value) => String(value || '').split(/[,;/|]+/))
    .map((part) => part.trim())
    .filter(Boolean)
  const unique = [...new Set(parts.map((part) => normalizeFormula(part)).filter(Boolean))]
  return {
    labels: parts,
    normalized: unique,
    incomplete: unique.length === 0,
  }
}

export async function checkCustomerAllergies(input: {
  customerId: string
  familyMemberId?: string | null
  genericName?: string | null
  activeIngredients?: string | null
  name?: string | null
  brand?: string | null
  medicineId?: string | null
}) {
  const allergies = await prisma.customerAllergy.findMany({
    where: {
      customerId: input.customerId,
      ...(input.familyMemberId ? { familyMemberId: input.familyMemberId } : {}),
    },
    include: { medicine: true },
  })
  const target = resolveIngredientLabels(input)
  if (!allergies.length) {
    return {
      status: 'no_known_match' as AllergyCheckStatus,
      message: 'No structured allergies are saved on this account. Absence of a match does not mean this medicine is safe for you.',
      matches: [] as Array<Record<string, unknown>>,
      escalateToPharmacist: false,
      ingredientInfoComplete: !target.incomplete,
    }
  }

  const matches: Array<{
    allergyId: string
    enteredName: string
    genericName: string
    reaction: string
    kind: 'exact_medicine' | 'ingredient' | 'possible_name'
  }> = []

  for (const allergy of allergies) {
    if (input.medicineId && allergy.medicineId && allergy.medicineId === input.medicineId) {
      matches.push({
        allergyId: allergy.id,
        enteredName: allergy.enteredName,
        genericName: allergy.genericName,
        reaction: allergy.reaction,
        kind: 'exact_medicine',
      })
      continue
    }
    const allergyIngredients = resolveIngredientLabels({
      genericName: allergy.genericName || allergy.medicine?.genericName,
      activeIngredients: allergy.genericName || allergy.medicine?.genericName,
    })
    const overlap =
      !target.incomplete &&
      allergyIngredients.normalized.some((item) => target.normalized.includes(item))
    if (overlap) {
      matches.push({
        allergyId: allergy.id,
        enteredName: allergy.enteredName,
        genericName: allergy.genericName,
        reaction: allergy.reaction,
        kind: 'ingredient',
      })
      continue
    }
    const entered = normalizeFormula(allergy.enteredName)
    const nameHit =
      entered &&
      (normalizeFormula(input.name || '') === entered ||
        normalizeFormula(input.brand || '') === entered ||
        normalizeFormula(input.genericName || '').includes(entered) ||
        normalizeFormula(input.name || '').includes(entered))
    if (nameHit) {
      matches.push({
        allergyId: allergy.id,
        enteredName: allergy.enteredName,
        genericName: allergy.genericName,
        reaction: allergy.reaction,
        kind: 'possible_name',
      })
    }
  }

  if (!matches.length) {
    return {
      status: (target.incomplete
        ? 'insufficient_ingredient_info'
        : 'no_known_match') as AllergyCheckStatus,
      message: target.incomplete
        ? 'Active ingredient information is incomplete, so the allergy check could not be completed.'
        : 'No known allergy match was found. This does not mean the medicine is safe for you.',
      matches: [],
      escalateToPharmacist: target.incomplete,
      ingredientInfoComplete: !target.incomplete,
    }
  }

  const known = matches.some((item) => item.kind === 'exact_medicine' || item.kind === 'ingredient')
  return {
    status: (known ? 'known_match' : 'possible_match') as AllergyCheckStatus,
    message: known
      ? 'A known allergy match was detected. Talk to a pharmacist before using this medicine.'
      : 'A possible allergy match was detected from the entered name. Confirm with a pharmacist.',
    matches,
    escalateToPharmacist: true,
    ingredientInfoComplete: !target.incomplete,
  }
}

export async function checkDrugInteractions(input: {
  items: Array<{
    genericName?: string | null
    activeIngredients?: string | null
    name?: string | null
    medicineId?: string | null
  }>
}) {
  const provider = (process.env.DRUG_INTERACTION_PROVIDER || '').trim().toLowerCase()
  const providerKey = (process.env.DRUG_INTERACTION_API_KEY || '').trim()
  // Live provider HTTP is not simulated. Verified Admin records are the source of truth for Phase 3.
  if (provider && provider !== 'none' && providerKey) {
    // Reserved for future real HTTP integration — do not invent results.
  }

  const resolved = input.items.map((item, index) => ({
    index,
    ...item,
    ...resolveIngredientLabels(item),
  }))
  const complete = resolved.filter((item) => !item.incomplete)
  const skippedIncomplete = resolved.length - complete.length
  if (complete.length < 2) {
    return {
      status: 'insufficient_ingredient_info' as InteractionCheckStatus,
      message:
        skippedIncomplete > 0
          ? 'One or more medicines lack verified ingredient data, so interaction checking is incomplete.'
          : 'At least two medicines with ingredient data are required for an interaction check.',
      interactions: [],
      escalateToPharmacist: true,
      providerAvailable: false,
      skippedIncomplete,
    }
  }

  const ingredients = [...new Set(complete.flatMap((item) => item.normalized))]
  if (ingredients.length < 2) {
    return {
      status: 'insufficient_ingredient_info' as InteractionCheckStatus,
      message: 'At least two distinct ingredients are required for an interaction check.',
      interactions: [],
      escalateToPharmacist: skippedIncomplete > 0,
      providerAvailable: false,
      skippedIncomplete,
    }
  }

  // Duplicate active ingredient detection (same ingredient appearing twice).
  const duplicateHits = ingredients.filter(
    (ingredient) => complete.filter((item) => item.normalized.includes(ingredient)).length > 1,
  )

  const pairKeys = new Set<string>()
  for (let i = 0; i < ingredients.length; i += 1) {
    for (let j = i + 1; j < ingredients.length; j += 1) {
      pairKeys.add(interactionPairKey(ingredients[i], ingredients[j]))
    }
  }

  const records = await prisma.drugInteraction.findMany({
    where: {
      pairKey: { in: [...pairKeys] },
      verificationStatus: 'verified',
    },
  })

  const interactions = [
    ...duplicateHits.map((ingredient) => ({
      severity: 'moderate' as InteractionSeverity,
      summary: `More than one selected medicine contains ${ingredient}.`,
      concern: 'Duplicate active ingredient exposure may increase side-effect risk.',
      nextStep: 'Talk to a pharmacist before combining products with the same active ingredient.',
      sourceName: 'Hera safety rule',
      sourceReference: 'duplicate-ingredient',
      verificationStatus: 'verified' as SafetyVerificationStatus,
      lastVerifiedAt: null as string | null,
      ingredients: [ingredient, ingredient],
    })),
    ...records.map((row) => ({
      severity: row.severity,
      summary: row.summary,
      concern: row.concern,
      nextStep: row.nextStep,
      sourceName: row.sourceName,
      sourceReference: row.sourceReference,
      verificationStatus: row.verificationStatus,
      lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
      ingredients: [row.ingredientA, row.ingredientB],
    })),
  ]

  if (!interactions.length) {
    return {
      status: 'no_verified_record' as InteractionCheckStatus,
      message:
        'No verified interaction record was found for these ingredients. This does not mean the combination is safe.',
      interactions: [],
      escalateToPharmacist: true,
      providerAvailable: false,
      skippedIncomplete,
    }
  }

  const serious = interactions.some((item) =>
    ['major', 'contraindicated'].includes(item.severity),
  )
  return {
    status: 'found' as InteractionCheckStatus,
    message: serious
      ? 'A serious verified interaction concern was found. Contact a pharmacist before use.'
      : 'Verified interaction information was found. Review details and ask a pharmacist if unsure.',
    interactions,
    escalateToPharmacist: true,
    providerAvailable: false,
    skippedIncomplete,
  }
}

export async function getMedicineMonograph(medicineId: string) {
  const row = await prisma.medicineMonograph.findUnique({
    where: { medicineId },
    include: {
      medicine: true,
      reviewer: { select: { id: true, name: true } },
    },
  })
  if (!row) {
    return {
      available: false,
      verificationStatus: 'incomplete' as SafetyVerificationStatus,
      message: 'No verified medicine information record is available yet.',
      monograph: null,
    }
  }
  return {
    available: true,
    verificationStatus: row.verificationStatus,
    message:
      row.verificationStatus === 'verified'
        ? 'Verified medicine information is available.'
        : 'Medicine information exists but is not fully verified.',
    monograph: {
      ...row,
      lastVerifiedAt: row.lastVerifiedAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      fields: {
        genericName: row.genericName || null,
        brandNames: row.brandNames || null,
        activeIngredients: row.activeIngredients || null,
        strengthForm: row.strengthForm || null,
        indications: row.indications || null,
        commonSideEffects: row.commonSideEffects || null,
        seriousWarnings: row.seriousWarnings || null,
        precautions: row.precautions || null,
        storage: row.storage || null,
        rxRequiredNote: row.rxRequiredNote || null,
        contraindications: row.contraindications || null,
      },
    },
  }
}

export async function buildSafetyBundle(input: {
  customerId?: string
  familyMemberId?: string | null
  medicineId?: string | null
  genericName?: string | null
  activeIngredients?: string | null
  name?: string | null
  brand?: string | null
  compareMedicationIds?: string[]
}) {
  const allergy = input.customerId
    ? await checkCustomerAllergies({
        customerId: input.customerId,
        familyMemberId: input.familyMemberId,
        medicineId: input.medicineId,
        genericName: input.genericName,
        activeIngredients: input.activeIngredients,
        name: input.name,
        brand: input.brand,
      })
    : {
        status: 'no_known_match' as AllergyCheckStatus,
        message: 'Sign in to run a personalized allergy check.',
        matches: [],
        escalateToPharmacist: false,
        ingredientInfoComplete: true,
      }

  let interactionItems: Array<{
    genericName?: string | null
    activeIngredients?: string | null
    name?: string | null
    medicineId?: string | null
  }> = [
    {
      genericName: input.genericName,
      activeIngredients: input.activeIngredients,
      name: input.name,
      medicineId: input.medicineId,
    },
  ]

  if (input.customerId) {
    const meds = await prisma.customerMedication.findMany({
      where: {
        customerId: input.customerId,
        ...(input.familyMemberId ? { familyMemberId: input.familyMemberId } : {}),
        active: true,
        ...(input.compareMedicationIds?.length
          ? { id: { in: input.compareMedicationIds } }
          : {}),
      },
      include: { medicine: true },
    })
    interactionItems = interactionItems.concat(
      meds.map((med) => ({
        genericName: med.genericName || med.medicine?.genericName,
        activeIngredients: med.medicine?.genericName,
        name: med.enteredName,
        medicineId: med.medicineId,
      })),
    )
  }

  const interactions = await checkDrugInteractions({ items: interactionItems })
  const monograph = input.medicineId
    ? await getMedicineMonograph(input.medicineId)
    : {
        available: false,
        verificationStatus: 'incomplete' as SafetyVerificationStatus,
        message: 'Medicine identity is required for monograph lookup.',
        monograph: null,
      }

  return {
    allergy,
    interactions,
    monograph,
    disclaimer:
      'Hera safety checks use structured customer data and pharmacist-verified records only. No result means a medicine is safe. Do not stop, start, or change medicines based on this app alone — talk to a pharmacist or doctor.',
  }
}

export async function upsertVerifiedInteraction(input: {
  reviewerId: string
  ingredientA: string
  ingredientB: string
  severity: InteractionSeverity
  summary: string
  concern?: string
  nextStep?: string
  sourceName: string
  sourceReference: string
  medicineAId?: string
  medicineBId?: string
  verify?: boolean
}) {
  const a = input.ingredientA.trim()
  const b = input.ingredientB.trim()
  if (!a || !b) throw new HttpError(400, 'Both ingredients are required')
  if (!input.sourceName.trim() || !input.sourceReference.trim()) {
    throw new HttpError(400, 'Source name and reference are required for interaction records')
  }
  if (!input.summary.trim()) throw new HttpError(400, 'Summary is required')
  const pairKey = interactionPairKey(a, b)
  if (!pairKey.includes('::')) throw new HttpError(400, 'Could not normalize ingredient pair')

  const row = await prisma.drugInteraction.upsert({
    where: { pairKey },
    create: {
      pairKey,
      ingredientA: a,
      ingredientB: b,
      medicineAId: input.medicineAId || null,
      medicineBId: input.medicineBId || null,
      severity: input.severity,
      summary: input.summary.trim(),
      concern: input.concern?.trim() || '',
      nextStep:
        input.nextStep?.trim() ||
        'Talk to a pharmacist before combining these medicines.',
      sourceName: input.sourceName.trim(),
      sourceReference: input.sourceReference.trim(),
      verificationStatus: input.verify ? 'verified' : 'unverified',
      lastVerifiedAt: input.verify ? new Date() : null,
      reviewerId: input.reviewerId,
    },
    update: {
      ingredientA: a,
      ingredientB: b,
      medicineAId: input.medicineAId || null,
      medicineBId: input.medicineBId || null,
      severity: input.severity,
      summary: input.summary.trim(),
      concern: input.concern?.trim() || '',
      nextStep:
        input.nextStep?.trim() ||
        'Talk to a pharmacist before combining these medicines.',
      sourceName: input.sourceName.trim(),
      sourceReference: input.sourceReference.trim(),
      verificationStatus: input.verify ? 'verified' : 'unverified',
      lastVerifiedAt: input.verify ? new Date() : null,
      reviewerId: input.reviewerId,
    },
  })
  await writeAudit({
    actorId: input.reviewerId,
    action: input.verify ? 'drug_interaction.verify' : 'drug_interaction.upsert',
    detail: `Interaction ${pairKey} saved`,
    meta: { interactionId: row.id, pairKey, severity: row.severity },
  })
  return row
}
