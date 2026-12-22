import type { ScanMethod, ScanResultStatus } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { mapCatalogProduct } from './catalogMap.js'
import { sellableStock } from './inventory.js'
import { money } from './money.js'
import { findMedicineAlternatives } from './medicineAlternatives.js'
import { lookupProductByCode } from './masterData.js'
import { extractMedicineFieldsFromOcr } from './scanFields.js'
import { classifyProductMatch, type MatchStatus } from './scanMatching.js'
import { createOrLinkPendingMedicine } from './pendingMedicineService.js'
import { recordScanHistory } from './scanHistoryService.js'
import { visionCapabilityStatus, type VisionRecognitionResult } from './visionProvider.js'
import { buildSafetyBundle } from './medicineSafety.js'
import { isCustomerListableStore } from '../domain/pakistanLocation.js'
import { getStoreOrderEligibility } from '../domain/storeAvailability.js'

async function safetyForIdentified(input: {
  customerId?: string
  medicineId?: string | null
  genericName?: string | null
  activeIngredients?: string | null
  name?: string | null
  brand?: string | null
}) {
  if (!input.customerId) return null
  try {
    const selfProfile = await prisma.familyMember.findFirst({
      where: {
        ownerId: input.customerId,
        isSelf: true,
        isActive: true,
      },
      select: { id: true },
    })

    if (!selfProfile) {
      throw new Error('Active Self family profile not found')
    }

    return await buildSafetyBundle({
      customerId: input.customerId,
      familyMemberId: selfProfile.id,
      medicineId: input.medicineId,
      genericName: input.genericName,
      activeIngredients: input.activeIngredients || input.genericName,
      name: input.name,
      brand: input.brand,
    })
  } catch {
    return {
      allergy: {
        status: 'insufficient_ingredient_info' as const,
        message: 'Allergy check could not be completed for this scan.',
        matches: [],
        escalateToPharmacist: true,
        ingredientInfoComplete: false,
      },
      interactions: {
        status: 'unavailable' as const,
        message: 'Interaction check could not be completed for this scan.',
        interactions: [],
        escalateToPharmacist: true,
        providerAvailable: false,
      },
      monograph: {
        available: false,
        verificationStatus: 'incomplete' as const,
        message: 'Medicine information is unavailable for this scan.',
        monograph: null,
      },
      disclaimer:
        'Hera safety checks use structured customer data and pharmacist-verified records only. No result means a medicine is safe.',
    }
  }
}

async function mapProductAvailability(productId: string, selectedStoreId?: string) {
  const product = await prisma.product.findUnique({
    where: { id: productId },
    include: { store: true, company: true },
  })
  if (!product) return null

  const stock = await sellableStock(product.id)
  const mapped = {
    ...mapCatalogProduct({ ...product, stock }),
    stock,
    inStock: product.published && stock > 0,
    outOfStock: stock <= 0,
    manufacturer: product.company?.name || '',
  }

  const siblings = await prisma.product.findMany({
    where: {
      sku: product.sku,
      held: false,
      onlineSale: true,
      published: true,
      store: { isOpen: true, status: 'active', acceptingOrders: true },
    },
    include: { store: true },
    orderBy: { price: 'asc' },
  })

  const otherStores: {
    productId: string
    storeId: string
    storeName: string
    price: number
    stock: number
    inStock: boolean
    selected: boolean
  }[] = []

  for (const row of siblings) {
    if (!isCustomerListableStore(row.store)) continue
    if (!getStoreOrderEligibility(row.store).eligible) continue
    const rowStock = await sellableStock(row.id)
    otherStores.push({
      productId: row.id,
      storeId: row.storeId,
      storeName: row.store.name,
      price: money(row.price),
      stock: rowStock,
      inStock: rowStock > 0,
      selected: Boolean(selectedStoreId && row.storeId === selectedStoreId),
    })
  }

  otherStores.sort((a, b) => {
    if (a.selected !== b.selected) return a.selected ? -1 : 1
    if (a.inStock !== b.inStock) return a.inStock ? -1 : 1
    return a.price - b.price
  })

  const selected =
    (selectedStoreId && otherStores.find((s) => s.storeId === selectedStoreId)) ||
    otherStores.find((s) => s.storeId === product.storeId) ||
    otherStores[0] ||
    null

  return {
    product: mapped,
    selectedStore: selected,
    otherStores: otherStores.filter((s) => !selected || s.productId !== selected.productId),
  }
}

export async function resolveBarcodeScan(input: {
  code: string
  storeId?: string
  customerId?: string
}) {
  const vision = visionCapabilityStatus()
  try {
    let product = await lookupProductByCode({ code: input.code, storeId: input.storeId })
    // Store-scoped miss: try global catalog identity before creating PendingMedicine,
    // then still compute availability against the selected store.
    if (!product && input.storeId) {
      product = await lookupProductByCode({ code: input.code })
    }
    if (!product) {
      const knownPending = await prisma.pendingMedicine.findFirst({
        where: {
          barcode: input.code.trim(),
          status: { in: ['approved', 'linked'] },
          linkedMedicineId: { not: null },
        },
        include: { linkedMedicine: true },
        orderBy: { reviewedAt: 'desc' },
      })
      if (knownPending?.linkedMedicine) {
        const med = knownPending.linkedMedicine
        if (input.customerId) {
          await recordScanHistory({
            customerId: input.customerId,
            method: 'barcode',
            status: 'exact',
            barcode: input.code,
            medicineId: med.id,
            storeId: input.storeId,
            matchLabel: 'Verified medicine (unavailable in store catalog)',
          })
        }
        const safety = await safetyForIdentified({
          customerId: input.customerId,
          medicineId: med.id,
          genericName: med.genericName,
          activeIngredients: med.genericName,
          name: med.canonicalName,
          brand: med.brand,
        })
        return {
          matchStatus: 'exact' as const,
          matchLabel: 'Verified medicine (currently unavailable for purchase)',
          exactMatch: {
            id: med.id,
            medicineId: med.id,
            name: med.canonicalName,
            brand: med.brand,
            genericName: med.genericName,
            strength: med.strength,
            dosageForm: med.dosageForm,
            manufacturer: med.manufacturer,
            unitLabel: knownPending.packSizeHint || '',
            unavailableForPurchase: true,
          },
          possibleMatches: [],
          extractedFields: {
            name: med.canonicalName,
            brand: med.brand,
            genericName: med.genericName,
            strength: med.strength,
            dosageForm: med.dosageForm,
            manufacturer: med.manufacturer,
            packSize: knownPending.packSizeHint || '',
          },
          pendingMedicine: null,
          availability: null,
          safety,
          ...vision,
        }
      }

      const fields = {
        name: '',
        brand: '',
        genericName: '',
        strength: '',
        dosageForm: '',
        manufacturer: '',
        packSize: '',
      }
      const pending = await createOrLinkPendingMedicine({
        fields,
        barcode: input.code,
        customerId: input.customerId,
        storeId: input.storeId,
        sourceRefs: { method: 'barcode' },
      })
      if (input.customerId) {
        await recordScanHistory({
          customerId: input.customerId,
          method: 'barcode',
          status: pending.pending ? 'pending_review' : 'unidentified',
          barcode: input.code,
          storeId: input.storeId,
          pendingMedicineId: pending.pending?.id,
          matchLabel: 'No catalog match for barcode',
        })
      }
      return {
        matchStatus: (pending.pending ? 'pending_review' : 'unidentified') as MatchStatus | 'pending_review',
        matchLabel: pending.pending
          ? 'No catalog match â€” submitted for medicine review'
          : 'No medicine matched this barcode',
        exactMatch: null,
        possibleMatches: [],
        extractedFields: fields,
        pendingMedicine: pending.pending
          ? { id: pending.pending.id, status: pending.pending.status, verified: false }
          : null,
        availability: null,
        ...vision,
      }
    }

    const availability = await mapProductAvailability(product.id, input.storeId)
    const classification = classifyProductMatch({
      fields: {
        name: product.name,
        brand: product.brand,
        genericName: product.genericName,
        strength: product.strength,
        dosageForm: '',
        manufacturer: '',
        packSize: product.unitLabel,
      },
      barcode: input.code,
      candidate: {
        id: product.id,
        name: product.name,
        brand: product.brand,
        genericName: product.genericName,
        strength: product.strength,
        unitLabel: product.unitLabel,
        barcode: product.barcode,
      },
      barcodeExact: true,
    })

    if (input.customerId) {
      await recordScanHistory({
        customerId: input.customerId,
        method: 'barcode',
        status: 'exact',
        barcode: input.code,
        productId: product.id,
        medicineId: product.medicineId,
        storeId: input.storeId || product.storeId,
        matchLabel: classification.label,
      })
    }

    const safety = await safetyForIdentified({
      customerId: input.customerId,
      medicineId: product.medicineId,
      genericName: product.genericName,
      activeIngredients: product.genericName,
      name: product.name,
      brand: product.brand,
    })

    return {
      matchStatus: 'exact' as const,
      matchLabel: classification.label,
      exactMatch: availability?.product ?? null,
      possibleMatches: [],
      extractedFields: {
        name: product.name,
        brand: product.brand,
        genericName: product.genericName,
        strength: product.strength,
        dosageForm: '',
        manufacturer: '',
        packSize: product.unitLabel,
      },
      pendingMedicine: null,
      availability,
      safety,
      ...vision,
    }
  } catch (error) {
    if (input.customerId) {
      await recordScanHistory({
        customerId: input.customerId,
        method: 'barcode',
        status: 'failed',
        barcode: input.code,
        storeId: input.storeId,
        matchLabel: error instanceof Error ? error.message : 'Lookup failed',
      })
    }
    throw error
  }
}

export async function resolveOcrIdentifyScan(input: {
  method: Extract<ScanMethod, 'ocr' | 'manual' | 'vision'>
  scannedText?: string
  query?: string
  barcode?: string | null
  storeId?: string
  customerId?: string
  imageUrl?: string
  imageBuffer?: Buffer | null
  aiResult?: VisionRecognitionResult | null
}) {
  const vision = visionCapabilityStatus()
  const text = (input.scannedText || input.query || '').trim()
  const ocrFields = extractMedicineFieldsFromOcr(text)
  const ai = input.aiResult ?? null
  const extractedFields = {
    name: ai?.fields?.name || ocrFields.name,
    brand: ai?.fields?.brand || ocrFields.brand,
    genericName: ai?.fields?.genericName || ocrFields.genericName,
    strength: ai?.fields?.strength || ocrFields.strength,
    dosageForm: ai?.fields?.dosageForm || ocrFields.dosageForm,
    manufacturer: ai?.fields?.manufacturer || ocrFields.manufacturer,
    packSize: ai?.fields?.packSize || ocrFields.packSize,
  }
  const effectiveBarcode = (input.barcode || ai?.barcode || '').trim() || null
  const aiSummary = ai
    ? {
        status: ai.ok ? ai.confidenceLevel : ai.errorCode || 'unavailable',
        ok: ai.ok,
        provider: ai.provider,
        model: ai.model,
        confidenceLevel: ai.confidenceLevel,
        confidenceScore: ai.confidenceScore,
        uncertainFields: ai.uncertainFields,
        uncertaintyReason: ai.uncertaintyReason,
        expiryDate: ai.expiryDate,
        batchNumber: ai.batchNumber,
        barcode: ai.barcode,
        errorCode: ai.errorCode ?? null,
        errorMessage: ai.errorMessage ?? null,
      }
    : null

  const identify = await findMedicineAlternatives({
    query: input.query || extractedFields.name || extractedFields.genericName || undefined,
    scannedText: input.scannedText,
    storeId: input.storeId,
  })

  const candidates = [
    identify.identified?.product
      ? {
          id: identify.identified.product.id,
          name: identify.identified.product.name,
          brand: identify.identified.product.brand,
          genericName: identify.identified.product.genericName,
          strength: identify.identified.product.strength,
          unitLabel: identify.identified.product.unitLabel,
          packSize: identify.identified.product.unitLabel,
        }
      : null,
    ...identify.exactAlternatives.map((p) => ({
      id: p.id,
      name: p.name,
      brand: p.brand,
      genericName: p.genericName,
      strength: p.strength,
      unitLabel: p.unitLabel,
      packSize: p.unitLabel,
    })),
    ...identify.relatedAlternatives.map((p) => ({
      id: p.id,
      name: p.name,
      brand: p.brand,
      genericName: p.genericName,
      strength: p.strength,
      unitLabel: p.unitLabel,
      packSize: p.unitLabel,
    })),
  ].filter(Boolean) as {
    id: string
    name: string
    brand: string
    genericName: string
    strength: string
    unitLabel: string
    packSize?: string
  }[]

  // Deduplicate by id
  const seen = new Set<string>()
  const unique = candidates.filter((c) => {
    if (seen.has(c.id)) return false
    seen.add(c.id)
    return true
  })

  let matchStatus: MatchStatus | 'pending_review' = 'unidentified'
  let matchLabel = identify.message || 'No medicine could be identified'
  let exactMatch: (typeof unique)[0] | null = null
  const possibleMatches: { product: (typeof unique)[0]; label: string; reasons: string[] }[] = []

  for (const candidate of unique) {
    const classification = classifyProductMatch({
      fields: extractedFields.name || extractedFields.genericName
        ? extractedFields
        : {
            ...extractedFields,
            name: identify.queryUsed || candidate.name,
            genericName: candidate.genericName,
            strength: candidate.strength,
            dosageForm: identify.identified?.dosageForm || extractedFields.dosageForm,
            packSize: candidate.unitLabel,
          },
      candidate,
    })
    if (classification.status === 'exact' && !exactMatch) {
      exactMatch = candidate
      matchStatus = 'exact'
      matchLabel = classification.label
    } else if (classification.status === 'possible' || classification.status === 'exact') {
      possibleMatches.push({
        product: candidate,
        label: classification.label,
        reasons: classification.reasons,
      })
      if (matchStatus === 'unidentified') {
        matchStatus = 'possible'
        matchLabel = classification.label
      }
    }
  }

  let canonicalMedicineMatch: {
    id: string
    canonicalName: string
    genericName: string
    brand: string
    manufacturer: string
    strength: string
    dosageForm: string
  } | null = null

  if (matchStatus === 'unidentified') {
    const medQuery = (input.query || extractedFields.name || extractedFields.genericName || '').trim()
    if (medQuery.length >= 2) {
      const meds = await prisma.medicine.findMany({
        where: {
          OR: [
            { canonicalName: { contains: medQuery, mode: 'insensitive' } },
            { genericName: { contains: medQuery, mode: 'insensitive' } },
            { brand: { contains: medQuery, mode: 'insensitive' } },
          ],
        },
        take: 10,
      })
      for (const med of meds) {
        const classification = classifyProductMatch({
          fields: extractedFields,
          candidate: {
            id: med.id,
            name: med.canonicalName,
            brand: med.brand,
            genericName: med.genericName,
            strength: med.strength,
            unitLabel: med.dosageForm,
          },
        })
        if (classification.status === 'exact' && !canonicalMedicineMatch) {
          canonicalMedicineMatch = med
          matchStatus = 'exact'
          matchLabel = 'Verified medicine (currently unavailable for purchase)'
        } else if (classification.status === 'possible') {
          possibleMatches.push({
            product: {
              id: med.id,
              name: med.canonicalName,
              brand: med.brand,
              genericName: med.genericName,
              strength: med.strength,
              unitLabel: '',
              packSize: '',
            },
            label: `${classification.label} (unavailable in store catalog)`,
            reasons: classification.reasons,
          })
          if (matchStatus === 'unidentified') {
            matchStatus = 'possible'
            matchLabel = 'Possible medicine match (currently unavailable for purchase)'
          }
        }
      }
    }
  }

  let pendingMedicine: { id: string; status: string; verified: false } | null = null
  let needsAssistanceRecommended = false
  const isLowConfidenceAi = Boolean(ai?.ok && ai.confidenceLevel === 'low')

  if (matchStatus === 'unidentified' && isLowConfidenceAi) {
    needsAssistanceRecommended = true
    matchLabel =
      ai?.uncertaintyReason ||
      'Low confidence image â€” take a clearer photo or ask a pharmacist for assistance'
  } else if (matchStatus === 'unidentified') {
    const pending = await createOrLinkPendingMedicine({
      fields: extractedFields,
      barcode: effectiveBarcode,
      ocrText: text,
      imageUrl: input.imageUrl,
      imageBuffer: input.imageBuffer,
      storeId: input.storeId,
      customerId: input.customerId,
      sourceRefs: {
        method: input.method,
        ...(aiSummary ? { ai: aiSummary } : {}),
      },
    })
    if (pending.pending) {
      pendingMedicine = {
        id: pending.pending.id,
        status: pending.pending.status,
        verified: false,
      }
      matchStatus = 'pending_review'
      matchLabel =
        pending.reason === 'uncertain_duplicate'
          ? 'Possible new medicine â€” duplicate review required'
          : pending.reason === 'exact_fingerprint'
            ? 'Linked to an existing pending medicine review'
            : 'No catalog match â€” submitted for medicine review'
    }
  }

  const primaryId = exactMatch?.id || possibleMatches[0]?.product.id
  const availability = primaryId ? await mapProductAvailability(primaryId, input.storeId) : null

  // Enrich possible matches with mapped products from identify payload when available
  const possibleMapped = possibleMatches
    .filter((p) => !exactMatch || p.product.id !== exactMatch.id)
    .slice(0, 8)
    .map((p) => {
      const fromExact = identify.exactAlternatives.find((a) => a.id === p.product.id)
      const fromRelated = identify.relatedAlternatives.find((a) => a.id === p.product.id)
      const product = fromExact || fromRelated || null
      return {
        matchLabel: p.label,
        reasons: p.reasons,
        product: product || p.product,
        isExactSubstitute: false,
      }
    })

  if (input.customerId) {
    const historyStatus: ScanResultStatus = pendingMedicine
      ? 'pending_review'
      : matchStatus === 'exact'
        ? 'exact'
        : matchStatus === 'possible'
          ? 'possible'
          : 'unidentified'
    await recordScanHistory({
      customerId: input.customerId,
      method: input.method,
      status: historyStatus,
      barcode: effectiveBarcode,
      queryText: input.query || extractedFields.name,
      ocrTextPreview: text,
      imageUrl: input.imageUrl,
      productId: exactMatch?.id || null,
      medicineId: canonicalMedicineMatch?.id || null,
      pendingMedicineId: pendingMedicine?.id || null,
      storeId: input.storeId,
      matchLabel,
      meta: {
        matchStatus,
        visionAvailable: vision.visionAvailable,
        needsAssistanceRecommended,
        ...(aiSummary ? { ai: aiSummary } : {}),
      },
    })
  }

  const primaryProduct =
    exactMatch
      ? identify.identified?.product && identify.identified.product.id === exactMatch.id
        ? identify.identified.product
        : identify.exactAlternatives.find((a) => a.id === exactMatch!.id) || exactMatch
      : canonicalMedicineMatch
        ? {
            id: canonicalMedicineMatch.id,
            medicineId: canonicalMedicineMatch.id,
            name: canonicalMedicineMatch.canonicalName,
            brand: canonicalMedicineMatch.brand,
            genericName: canonicalMedicineMatch.genericName,
            strength: canonicalMedicineMatch.strength,
            dosageForm: canonicalMedicineMatch.dosageForm,
            manufacturer: canonicalMedicineMatch.manufacturer,
            unitLabel: '',
            unavailableForPurchase: true,
          }
        : null

  let medicineId =
    canonicalMedicineMatch?.id ??
    (primaryProduct && 'medicineId' in primaryProduct
      ? ((primaryProduct as { medicineId?: string | null }).medicineId ?? null)
      : null)
  if (!medicineId && primaryProduct?.id) {
    const linked = await prisma.product.findUnique({
      where: { id: primaryProduct.id },
      select: { medicineId: true },
    })
    medicineId = linked?.medicineId ?? null
  }

  const safety = await safetyForIdentified({
    customerId: input.customerId,
    medicineId,
    genericName:
      extractedFields.genericName ||
      (primaryProduct && 'genericName' in primaryProduct
        ? String((primaryProduct as { genericName?: string }).genericName || '')
        : ''),
    activeIngredients: extractedFields.genericName,
    name: extractedFields.name || (primaryProduct && 'name' in primaryProduct ? String((primaryProduct as { name?: string }).name || '') : ''),
    brand: extractedFields.brand || (primaryProduct && 'brand' in primaryProduct ? String((primaryProduct as { brand?: string }).brand || '') : ''),
  })

  return {
    matchStatus,
    matchLabel,
    exactMatch: primaryProduct,
    possibleMatches: possibleMapped,
    relatedAlternatives: identify.relatedAlternatives.map((p) => ({
      ...p,
      isExactSubstitute: false,
    })),
    exactAlternatives: identify.exactAlternatives,
    identified: identify.identified,
    formulaVerified: identify.formulaVerified,
    safetyNote: identify.safetyNote,
    message: identify.message,
    queryUsed: identify.queryUsed,
    extractedFields,
    ocrText: text,
    pendingMedicine,
    needsAssistanceRecommended,
    ai: aiSummary,
    availability,
    safety,
    verificationStatus: pendingMedicine
      ? 'pending_review'
      : matchStatus === 'exact'
        ? 'catalog_verified'
        : matchStatus === 'possible'
          ? 'needs_customer_confirmation'
          : 'unverified',
    ...vision,
  }
}
