import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import type { CodDiscrepancyCategory, CodDiscrepancyStatus } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { dec, money } from './money.js'

export const DISCREPANCY_CATEGORIES = [
  'short_cash',
  'excess_cash',
  'missing_collection',
  'incorrect_amount',
  'duplicate_tx',
] as const

const EVIDENCE_DIR = path.resolve('private/cod-discrepancies')
fs.mkdirSync(EVIDENCE_DIR, { recursive: true })

const ALLOWED_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'application/pdf'])
const MAX_EVIDENCE_BYTES = 5 * 1024 * 1024

function discrepancyRef() {
  const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '')
  const rand = randomBytes(3).toString('hex').toUpperCase()
  return `DISC-${stamp}-${rand}`
}

export async function createRiderDiscrepancy(input: {
  riderId: string
  storeId: string
  category: CodDiscrepancyCategory
  explanation: string
  orderNumber?: string
  submissionId?: string
  expectedAmount?: number | null
  actualAmount?: number | null
  evidence?: { buffer: Buffer; mimeType: string } | null
}) {
  const explanation = input.explanation.trim()
  if (explanation.length < 5) {
    throw new HttpError(400, 'Enter a clear discrepancy explanation (at least 5 characters)')
  }

  const orderNumber = (input.orderNumber || '').trim()
  if (orderNumber) {
    const order = await prisma.order.findFirst({
      where: { number: orderNumber, riderId: input.riderId, storeId: input.storeId },
      select: { id: true },
    })
    if (!order) {
      throw new HttpError(404, 'Order not found for this rider')
    }
  }

  if (input.submissionId) {
    const sub = await prisma.codCashSubmission.findFirst({
      where: { id: input.submissionId, riderId: input.riderId, storeId: input.storeId },
      select: { id: true },
    })
    if (!sub) {
      throw new HttpError(404, 'COD submission not found for this rider')
    }
  }

  const existingOpen = await prisma.codDiscrepancyReport.findFirst({
    where: {
      riderId: input.riderId,
      storeId: input.storeId,
      category: input.category,
      status: 'open',
      ...(orderNumber ? { orderNumber } : {}),
      ...(input.submissionId ? { submissionId: input.submissionId } : {}),
    },
    select: { id: true },
  })
  if (existingOpen) {
    throw new HttpError(
      409,
      'An open discrepancy report for this item and category already exists',
      'DISCREPANCY_DUPLICATE',
    )
  }

  let evidenceStorageKey = ''
  let evidenceMimeType = ''
  if (input.evidence) {
    if (!ALLOWED_MIMES.has(input.evidence.mimeType)) {
      throw new HttpError(400, 'Evidence must be JPEG, PNG, WebP, or PDF')
    }
    if (input.evidence.buffer.byteLength > MAX_EVIDENCE_BYTES) {
      throw new HttpError(400, 'Evidence file must be 5 MB or smaller')
    }
    if (input.evidence.buffer.byteLength < 1) {
      throw new HttpError(400, 'Evidence file is empty')
    }
    const ext =
      input.evidence.mimeType === 'application/pdf'
        ? '.pdf'
        : input.evidence.mimeType === 'image/png'
          ? '.png'
          : input.evidence.mimeType === 'image/webp'
            ? '.webp'
            : '.jpg'
    evidenceStorageKey = `disc-${randomBytes(16).toString('hex')}${ext}`
    evidenceMimeType = input.evidence.mimeType
    fs.writeFileSync(path.join(EVIDENCE_DIR, evidenceStorageKey), input.evidence.buffer)
  }

  const created = await prisma.codDiscrepancyReport.create({
    data: {
      reference: discrepancyRef(),
      riderId: input.riderId,
      storeId: input.storeId,
      submissionId: input.submissionId || null,
      orderNumber,
      category: input.category,
      expectedAmount: input.expectedAmount != null ? dec(input.expectedAmount) : null,
      actualAmount: input.actualAmount != null ? dec(input.actualAmount) : null,
      explanation,
      evidenceStorageKey,
      evidenceMimeType,
      status: 'open',
    },
    include: {
      rider: { select: { id: true, name: true } },
      store: { select: { id: true, name: true } },
      reviewedBy: { select: { id: true, name: true } },
      submission: { select: { reference: true } },
    },
  })

  await prisma.notice
    .create({
      data: {
        title: `COD discrepancy · ${created.reference}`,
        body: `${created.rider.name} reported ${created.category.replaceAll('_', ' ')}${orderNumber ? ` on ${orderNumber}` : ''}: ${explanation}`,
        at: 'Just now',
        page: 'riders',
      },
    })
    .catch(() => undefined)

  return mapDiscrepancy(created)
}

export async function listRiderDiscrepancies(riderId: string) {
  const rows = await prisma.codDiscrepancyReport.findMany({
    where: { riderId },
    include: {
      rider: { select: { id: true, name: true } },
      store: { select: { id: true, name: true } },
      reviewedBy: { select: { id: true, name: true } },
      submission: { select: { reference: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
  })
  return rows.map(mapDiscrepancy)
}

export async function listAdminDiscrepancies(storeIds: string[] | null) {
  const rows = await prisma.codDiscrepancyReport.findMany({
    where: storeIds ? { storeId: { in: storeIds } } : {},
    include: {
      rider: { select: { id: true, name: true } },
      store: { select: { id: true, name: true } },
      reviewedBy: { select: { id: true, name: true } },
      submission: { select: { reference: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
  return rows.map(mapDiscrepancy)
}

export async function reviewAdminDiscrepancy(input: {
  discrepancyId: string
  adminId: string
  status: Exclude<CodDiscrepancyStatus, 'open'>
  adminNote: string
  allowedStoreIds: string[] | null
}) {
  const note = input.adminNote.trim()
  if (note.length < 3) {
    throw new HttpError(400, 'Enter a review note (at least 3 characters)')
  }

  return prisma.$transaction(async (tx) => {
    const existing = await tx.codDiscrepancyReport.findUnique({ where: { id: input.discrepancyId } })
    if (!existing) throw new HttpError(404, 'Discrepancy report not found')
    if (input.allowedStoreIds && !input.allowedStoreIds.includes(existing.storeId)) {
      throw new HttpError(403, 'You cannot review discrepancies for this pharmacy')
    }
    if (existing.status === 'resolved' || existing.status === 'rejected') {
      throw new HttpError(409, 'This discrepancy report is already closed', 'DISCREPANCY_CLOSED')
    }

    const updated = await tx.codDiscrepancyReport.update({
      where: { id: existing.id },
      data: {
        status: input.status,
        adminNote: note,
        reviewedById: input.adminId,
        reviewedAt: new Date(),
      },
      include: {
        rider: { select: { id: true, name: true } },
        store: { select: { id: true, name: true } },
        reviewedBy: { select: { id: true, name: true } },
        submission: { select: { reference: true } },
      },
    })
    return mapDiscrepancy(updated)
  })
}

export async function resolveDiscrepancyEvidenceFile(storageKey: string) {
  const safe = path.basename(storageKey)
  if (!safe || safe !== storageKey) {
    throw new HttpError(400, 'Invalid evidence path')
  }
  const full = path.join(EVIDENCE_DIR, safe)
  if (!fs.existsSync(full)) {
    throw new HttpError(404, 'Discrepancy evidence file not found')
  }
  return full
}

function mapDiscrepancy(row: {
  id: string
  reference: string
  riderId: string
  storeId: string
  submissionId: string | null
  orderNumber: string
  category: CodDiscrepancyCategory
  expectedAmount: { toString(): string } | number | null
  actualAmount: { toString(): string } | number | null
  explanation: string
  evidenceStorageKey: string
  evidenceMimeType: string
  status: CodDiscrepancyStatus
  adminNote: string
  reviewedAt: Date | null
  createdAt: Date
  rider?: { id: string; name: string } | null
  store?: { id: string; name: string } | null
  reviewedBy?: { id: string; name: string } | null
  submission?: { reference: string } | null
}) {
  return {
    id: row.id,
    reference: row.reference,
    riderId: row.riderId,
    riderName: row.rider?.name ?? '',
    storeId: row.storeId,
    storeName: row.store?.name ?? '',
    submissionId: row.submissionId,
    submissionReference: row.submission?.reference ?? null,
    orderNumber: row.orderNumber,
    category: row.category,
    expectedAmount: row.expectedAmount != null ? money(row.expectedAmount as never) : null,
    actualAmount: row.actualAmount != null ? money(row.actualAmount as never) : null,
    explanation: row.explanation,
    hasEvidence: Boolean(row.evidenceStorageKey),
    evidenceMimeType: row.evidenceMimeType || null,
    status: row.status,
    adminNote: row.adminNote,
    reviewedByName: row.reviewedBy?.name ?? null,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  }
}
