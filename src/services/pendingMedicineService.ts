import { createHash } from 'node:crypto'
import type { PendingMedicineStatus, Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { writeAudit } from './permissions.js'
import type { ExtractedMedicineFields } from './scanFields.js'
import { missingExtractedFields } from './scanFields.js'
import { isUncertainDuplicateFingerprint, pendingFingerprint } from './scanMatching.js'

export function hashImageBuffer(buffer?: Buffer | null) {
  if (!buffer?.length) return ''
  return createHash('sha256').update(buffer).digest('hex')
}

export async function createOrLinkPendingMedicine(input: {
  fields: ExtractedMedicineFields
  barcode?: string | null
  ocrText?: string
  imageUrl?: string
  imageBuffer?: Buffer | null
  storeId?: string | null
  customerId?: string | null
  sourceRefs?: Record<string, unknown>
}) {
  const fingerprint = pendingFingerprint({ barcode: input.barcode, fields: input.fields })
  if (!fingerprint) {
    return { created: false as const, pending: null, reason: 'insufficient_identity' as const }
  }

  const existing = await prisma.pendingMedicine.findUnique({ where: { fingerprint } })
  if (existing) {
    await writeAudit({
      actorId: input.customerId,
      storeId: input.storeId,
      action: 'pending_medicine.relink',
      detail: `Scan linked to existing pending ${existing.id}`,
      meta: { pendingMedicineId: existing.id, fingerprint },
    })
    return { created: false as const, pending: existing, reason: 'exact_fingerprint' as const }
  }

  // Uncertain: same generic+strength fingerprint family with different name/pack
  const open = await prisma.pendingMedicine.findMany({
    where: { status: { in: ['pending', 'under_review', 'needs_review', 'needs_information'] } },
    orderBy: { createdAt: 'desc' },
    take: 200,
    select: { id: true, fingerprint: true },
  })
  const uncertain = open.find((row) => isUncertainDuplicateFingerprint(fingerprint, row.fingerprint))

  const missing = missingExtractedFields(input.fields)
  const imageHash = hashImageBuffer(input.imageBuffer)

  const pending = await prisma.pendingMedicine.create({
    data: {
      status: (uncertain ? 'needs_review' : 'pending') as PendingMedicineStatus,
      barcode: input.barcode?.trim() || null,
      nameHint: input.fields.name,
      brandHint: input.fields.brand,
      genericHint: input.fields.genericName,
      strengthHint: input.fields.strength,
      formHint: input.fields.dosageForm,
      manufacturerHint: input.fields.manufacturer,
      packSizeHint: input.fields.packSize,
      ocrText: (input.ocrText || '').slice(0, 8000),
      imageUrl: input.imageUrl || '',
      imageHash,
      fingerprint,
      missingFields: missing,
      sourceRefs: (input.sourceRefs || {}) as Prisma.InputJsonValue,
      uncertainDuplicateOfId: uncertain?.id ?? null,
      createdByCustomerId: input.customerId || null,
      storeId: input.storeId || null,
    },
  })

  await writeAudit({
    actorId: input.customerId,
    storeId: input.storeId,
    action: uncertain ? 'pending_medicine.uncertain_duplicate' : 'pending_medicine.create',
    detail: uncertain
      ? `Pending medicine ${pending.id} flagged for uncertain duplicate review of ${uncertain.id}`
      : `Pending medicine ${pending.id} created from scan`,
    meta: { pendingMedicineId: pending.id, fingerprint, uncertainOf: uncertain?.id ?? null },
  })

  return {
    created: true as const,
    pending,
    reason: uncertain ? ('uncertain_duplicate' as const) : ('created' as const),
  }
}

/** Admin foundation: approve/reject/link. Never creates a sellable Product. */
export async function decidePendingMedicine(input: {
  id: string
  action: 'approve' | 'reject' | 'link'
  reviewerId: string
  notes?: string
  medicineId?: string
}) {
  const row = await prisma.pendingMedicine.findUnique({ where: { id: input.id } })
  if (!row) return null

  if (input.action === 'link') {
    if (!input.medicineId) throw new Error('medicineId_required')
    const medicine = await prisma.medicine.findUnique({ where: { id: input.medicineId } })
    if (!medicine) throw new Error('medicine_not_found')
    const updated = await prisma.pendingMedicine.update({
      where: { id: row.id },
      data: {
        status: 'linked',
        linkedMedicineId: medicine.id,
        reviewerId: input.reviewerId,
        reviewNotes: input.notes?.trim() || '',
        reviewedAt: new Date(),
      },
    })
    await writeAudit({
      actorId: input.reviewerId,
      storeId: row.storeId,
      action: 'pending_medicine.link',
      detail: `Pending ${row.id} linked to medicine ${medicine.id}`,
      meta: { pendingMedicineId: row.id, medicineId: medicine.id },
    })
    return updated
  }

  const status: PendingMedicineStatus = input.action === 'approve' ? 'approved' : 'rejected'
  const updated = await prisma.pendingMedicine.update({
    where: { id: row.id },
    data: {
      status,
      reviewerId: input.reviewerId,
      reviewNotes: input.notes?.trim() || '',
      reviewedAt: new Date(),
    },
  })
  await writeAudit({
    actorId: input.reviewerId,
    storeId: row.storeId,
    action: `pending_medicine.${input.action}`,
    detail: `Pending ${row.id} marked ${status}`,
    meta: { pendingMedicineId: row.id },
  })
  return updated
}
