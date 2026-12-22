import type { PendingMedicineStatus, Prisma } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { notifyCustomer } from './notifications.js'
import { writeAudit } from './permissions.js'
import { sendCustomerMessage, getCustomerThreadForCustomer } from './pharmacistChat.js'

export async function getScannerOverview() {
  const [
    pending,
    underReview,
    needsReview,
    needsInformation,
    approved,
    rejected,
    linked,
    openReports,
    openAssistance,
    recentScans,
    recentPending,
    recentReports,
  ] = await Promise.all([
    prisma.pendingMedicine.count({ where: { status: 'pending' } }),
    prisma.pendingMedicine.count({ where: { status: 'under_review' } }),
    prisma.pendingMedicine.count({ where: { status: 'needs_review' } }),
    prisma.pendingMedicine.count({ where: { status: 'needs_information' } }),
    prisma.pendingMedicine.count({ where: { status: 'approved' } }),
    prisma.pendingMedicine.count({ where: { status: 'rejected' } }),
    prisma.pendingMedicine.count({ where: { status: 'linked' } }),
    prisma.medicineInfoReport.count({ where: { status: { in: ['open', 'investigating', 'needs_information'] } } }),
    prisma.scannerAssistanceRequest.count({
      where: { status: { in: ['open', 'assigned', 'in_progress', 'waiting_customer'] } },
    }),
    prisma.scanHistory.findMany({
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: {
        id: true,
        method: true,
        status: true,
        matchLabel: true,
        barcode: true,
        createdAt: true,
        customerId: true,
      },
    }),
    prisma.pendingMedicine.findMany({
      orderBy: { createdAt: 'desc' },
      take: 8,
      select: {
        id: true,
        status: true,
        nameHint: true,
        barcode: true,
        createdAt: true,
      },
    }),
    prisma.medicineInfoReport.findMany({
      orderBy: { createdAt: 'desc' },
      take: 8,
      select: {
        id: true,
        status: true,
        category: true,
        createdAt: true,
      },
    }),
  ])

  const uncertainScans = await prisma.scanHistory.count({
    where: { status: { in: ['possible', 'pending_review', 'unidentified'] } },
  })

  return {
    stats: {
      pendingMedicines: pending + underReview,
      uncertainMatches: uncertainScans + needsReview,
      duplicateReviews: needsReview,
      verifiedMedicines: approved + linked,
      rejectedMedicines: rejected,
      needsInformation,
      incorrectInfoReports: openReports,
      openAssistance,
    },
    recentActivity: {
      scans: recentScans.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      })),
      pending: recentPending.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      })),
      reports: recentReports.map((row) => ({
        ...row,
        createdAt: row.createdAt.toISOString(),
      })),
    },
  }
}

export async function listPendingMedicines(input: {
  page?: number
  limit?: number
  status?: string
  q?: string
  from?: string
  to?: string
  duplicatesOnly?: boolean
}) {
  const page = Math.max(1, input.page || 1)
  const limit = Math.min(50, Math.max(1, input.limit || 20))
  const where: Prisma.PendingMedicineWhereInput = {}
  if (input.duplicatesOnly) {
    where.OR = [
      { status: 'needs_review' },
      { uncertainDuplicateOfId: { not: null } },
    ]
  } else if (input.status) {
    where.status = input.status as PendingMedicineStatus
  }
  if (input.q?.trim()) {
    const q = input.q.trim()
    where.AND = [
      ...(Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : []),
      {
        OR: [
          { nameHint: { contains: q, mode: 'insensitive' } },
          { genericHint: { contains: q, mode: 'insensitive' } },
          { brandHint: { contains: q, mode: 'insensitive' } },
          { manufacturerHint: { contains: q, mode: 'insensitive' } },
          { barcode: { contains: q, mode: 'insensitive' } },
        ],
      },
    ]
  }
  if (input.from || input.to) {
    where.createdAt = {}
    if (input.from) where.createdAt.gte = new Date(input.from)
    if (input.to) where.createdAt.lte = new Date(input.to)
  }

  const [total, items] = await Promise.all([
    prisma.pendingMedicine.count({ where }),
    prisma.pendingMedicine.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      skip: (page - 1) * limit,
      take: limit,
      include: {
        linkedMedicine: true,
        uncertainDuplicateOf: true,
        reviewer: { select: { id: true, name: true, email: true } },
        createdByCustomer: { select: { id: true, name: true, email: true } },
      },
    }),
  ])
  return { page, limit, total, items }
}

export async function updatePendingMedicineFields(input: {
  id: string
  reviewerId: string
  patch: {
    nameHint?: string
    brandHint?: string
    genericHint?: string
    strengthHint?: string
    formHint?: string
    manufacturerHint?: string
    packSizeHint?: string
    barcode?: string | null
    reviewNotes?: string
  }
}) {
  const row = await prisma.pendingMedicine.findUnique({ where: { id: input.id } })
  if (!row) throw new HttpError(404, 'Pending medicine not found')
  if (row.status === 'approved' || row.status === 'rejected' || row.status === 'linked') {
    throw new HttpError(409, 'This pending record is already decided')
  }
  const updated = await prisma.pendingMedicine.update({
    where: { id: row.id },
    data: {
      ...input.patch,
      status: row.status === 'pending' ? 'under_review' : row.status,
      reviewerId: input.reviewerId,
    },
  })
  await writeAudit({
    actorId: input.reviewerId,
    storeId: row.storeId,
    action: 'pending_medicine.edit',
    detail: `Edited pending medicine ${row.id}`,
    meta: { pendingMedicineId: row.id },
  })
  return updated
}

/** Approve creates/links Medicine identity only — never Product/stock/price. */
export async function approvePendingAsMedicine(input: {
  id: string
  reviewerId: string
  notes?: string
}) {
  return prisma.$transaction(async (tx) => {
    const row = await tx.pendingMedicine.findUnique({ where: { id: input.id } })
    if (!row) throw new HttpError(404, 'Pending medicine not found')
    if (row.status === 'approved' || row.status === 'linked') {
      throw new HttpError(409, 'Already approved or linked')
    }
    if (row.status === 'rejected') {
      throw new HttpError(409, 'Rejected records cannot be approved')
    }

    let medicineId = row.linkedMedicineId
    if (!medicineId) {
      const canonicalName = row.nameHint || row.genericHint || row.brandHint || 'Pending medicine'
      const existingMed = await tx.medicine.findFirst({
        where: {
          canonicalName: { equals: canonicalName, mode: 'insensitive' },
          genericName: { equals: row.genericHint || '', mode: 'insensitive' },
          strength: { equals: row.strengthHint || '', mode: 'insensitive' },
          dosageForm: { equals: row.formHint || '', mode: 'insensitive' },
        },
        select: { id: true },
      })
      if (existingMed) {
        medicineId = existingMed.id
      } else {
        const medicine = await tx.medicine.create({
          data: {
            canonicalName,
            genericName: row.genericHint,
            brand: row.brandHint,
            manufacturer: row.manufacturerHint,
            strength: row.strengthHint,
            dosageForm: row.formHint,
          },
        })
        medicineId = medicine.id
      }
    }

    const updated = await tx.pendingMedicine.update({
      where: { id: row.id },
      data: {
        status: 'approved',
        linkedMedicineId: medicineId,
        reviewerId: input.reviewerId,
        reviewNotes: input.notes?.trim() || row.reviewNotes,
        reviewedAt: new Date(),
      },
    })

    await tx.auditLog.create({
      data: {
        actorId: input.reviewerId,
        storeId: row.storeId,
        action: 'pending_medicine.approve',
        detail: `Approved pending ${row.id} as medicine ${medicineId} (no sellable product created)`,
        meta: { pendingMedicineId: row.id, medicineId, sellable: false },
      },
    })

    if (row.createdByCustomerId) {
      await notifyCustomer({
        customerId: row.createdByCustomerId,
        type: 'scanner_medicine_verified',
        title: 'Medicine review update',
        body: 'A scanned medicine was verified. It is not orderable until a pharmacy registers a product.',
        data: { pendingMedicineId: row.id, medicineId },
      })
    }

    return { pending: updated, medicineId, sellableCreated: false as const }
  })
}

export async function markPendingNeedsInformation(input: {
  id: string
  reviewerId: string
  notes: string
}) {
  const notes = input.notes.trim()
  if (!notes) throw new HttpError(400, 'Add a reason so the customer knows what is missing')
  const row = await prisma.pendingMedicine.findUnique({ where: { id: input.id } })
  if (!row) throw new HttpError(404, 'Pending medicine not found')
  const updated = await prisma.pendingMedicine.update({
    where: { id: row.id },
    data: {
      status: 'needs_information',
      reviewerId: input.reviewerId,
      reviewNotes: notes,
      reviewedAt: new Date(),
    },
  })
  await writeAudit({
    actorId: input.reviewerId,
    storeId: row.storeId,
    action: 'pending_medicine.needs_information',
    detail: `Requested more info for pending ${row.id}`,
    meta: { pendingMedicineId: row.id },
  })
  if (row.createdByCustomerId) {
    await notifyCustomer({
      customerId: row.createdByCustomerId,
      type: 'scanner_needs_information',
      title: 'More scan details needed',
      body: 'A pharmacist needs clearer medicine details for your recent scan.',
      data: { pendingMedicineId: row.id },
    })
  }
  return updated
}

export async function resolveUncertainDuplicate(input: {
  id: string
  reviewerId: string
  action: 'confirm_duplicate' | 'mark_separate' | 'request_information'
  medicineId?: string
  notes?: string
}) {
  const row = await prisma.pendingMedicine.findUnique({
    where: { id: input.id },
    include: { uncertainDuplicateOf: true },
  })
  if (!row) throw new HttpError(404, 'Pending medicine not found')
  if (row.status === 'linked' || row.status === 'approved' || row.status === 'rejected') {
    throw new HttpError(409, 'This duplicate candidate was already decided')
  }

  if (input.action === 'request_information') {
    return markPendingNeedsInformation({
      id: row.id,
      reviewerId: input.reviewerId,
      notes: input.notes || 'Please provide clearer packaging details',
    })
  }

  if (input.action === 'mark_separate') {
    const updated = await prisma.pendingMedicine.update({
      where: { id: row.id },
      data: {
        status: 'pending',
        uncertainDuplicateOfId: null,
        reviewerId: input.reviewerId,
        reviewNotes: input.notes?.trim() || 'Marked as separate medicine',
        reviewedAt: new Date(),
      },
    })
    await writeAudit({
      actorId: input.reviewerId,
      storeId: row.storeId,
      action: 'pending_medicine.mark_separate',
      detail: `Pending ${row.id} marked separate from uncertain duplicate`,
      meta: { pendingMedicineId: row.id },
    })
    return updated
  }

  // confirm_duplicate → link
  const targetMedicineId =
    input.medicineId ||
    row.linkedMedicineId ||
    row.uncertainDuplicateOf?.linkedMedicineId ||
    undefined
  if (!targetMedicineId) {
    // Link to the other pending's future identity by pointing uncertain parent and status linked without medicine? Prefer requiring medicineId
    throw new HttpError(400, 'medicineId is required to confirm an exact duplicate link')
  }

  const updated = await prisma.pendingMedicine.update({
    where: { id: row.id },
    data: {
      status: 'linked',
      linkedMedicineId: targetMedicineId,
      reviewerId: input.reviewerId,
      reviewNotes: input.notes?.trim() || 'Confirmed duplicate and linked',
      reviewedAt: new Date(),
    },
  })
  await writeAudit({
    actorId: input.reviewerId,
    storeId: row.storeId,
    action: 'pending_medicine.confirm_duplicate',
    detail: `Pending ${row.id} linked as duplicate of medicine ${targetMedicineId}`,
    meta: { pendingMedicineId: row.id, medicineId: targetMedicineId },
  })
  return updated
}

export async function searchCanonicalMedicines(q?: string, limit = 25) {
  const query = (q || '').trim()
  return prisma.medicine.findMany({
    where: query
      ? {
          OR: [
            { canonicalName: { contains: query, mode: 'insensitive' } },
            { genericName: { contains: query, mode: 'insensitive' } },
            { brand: { contains: query, mode: 'insensitive' } },
            { manufacturer: { contains: query, mode: 'insensitive' } },
          ],
        }
      : {},
    orderBy: { canonicalName: 'asc' },
    take: Math.min(50, Math.max(1, limit)),
  })
}

export async function listUncertainScans(input: { page?: number; limit?: number; q?: string; status?: string }) {
  const page = Math.max(1, input.page || 1)
  const limit = Math.min(50, Math.max(1, input.limit || 20))
  const allowedStatuses = ['possible', 'pending_review', 'unidentified'] as const
  const statusFilter =
    input.status && allowedStatuses.includes(input.status as (typeof allowedStatuses)[number])
      ? [input.status as (typeof allowedStatuses)[number]]
      : [...allowedStatuses]
  const where: Prisma.ScanHistoryWhereInput = {
    status: { in: statusFilter },
  }
  if (input.q?.trim()) {
    const q = input.q.trim()
    where.OR = [
      { matchLabel: { contains: q, mode: 'insensitive' } },
      { queryText: { contains: q, mode: 'insensitive' } },
      { barcode: { contains: q, mode: 'insensitive' } },
      { ocrTextPreview: { contains: q, mode: 'insensitive' } },
    ]
  }
  const [total, items] = await Promise.all([
    prisma.scanHistory.count({ where }),
    prisma.scanHistory.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: {
        pendingMedicine: true,
        product: { select: { id: true, name: true, brand: true, strength: true, unitLabel: true } },
        medicine: true,
      },
    }),
  ])
  return { page, limit, total, items }
}

export async function createMedicineInfoReport(input: {
  customerId: string
  category: string
  description: string
  productId?: string
  medicineId?: string
  pendingMedicineId?: string
  scanHistoryId?: string
}) {
  const category = input.category.trim()
  const description = input.description.trim()
  if (!category) throw new HttpError(400, 'Choose a report category')
  if (description.length < 5) throw new HttpError(400, 'Describe the incorrect information')
  const fingerprint = [
    input.customerId,
    category.toLowerCase(),
    input.productId || '',
    input.medicineId || '',
    input.pendingMedicineId || '',
    description.slice(0, 80).toLowerCase(),
  ].join('|')

  const recent = await prisma.medicineInfoReport.findFirst({
    where: {
      fingerprint,
      createdAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
    },
  })
  if (recent) {
    throw new HttpError(409, 'You already submitted a similar report recently')
  }

  const report = await prisma.medicineInfoReport.create({
    data: {
      customerId: input.customerId,
      category,
      description,
      productId: input.productId || null,
      medicineId: input.medicineId || null,
      pendingMedicineId: input.pendingMedicineId || null,
      scanHistoryId: input.scanHistoryId || null,
      fingerprint,
    },
  })

  await writeAudit({
    actorId: input.customerId,
    action: 'medicine_info_report.create',
    detail: `Customer reported incorrect medicine information`,
    meta: { reportId: report.id, category },
  })

  await prisma.notice.create({
    data: {
      title: 'Incorrect medicine information report',
      body: `${category}: ${description.slice(0, 120)}`,
      at: new Date().toISOString(),
      page: 'scanner',
      kind: 'scanner_report',
    },
  })

  return report
}

export async function decideMedicineInfoReport(input: {
  id: string
  reviewerId: string
  action: 'investigate' | 'resolve' | 'reject' | 'needs_information'
  notes?: string
}) {
  const row = await prisma.medicineInfoReport.findUnique({ where: { id: input.id } })
  if (!row) throw new HttpError(404, 'Report not found')
  const statusMap = {
    investigate: 'investigating',
    resolve: 'resolved',
    reject: 'rejected',
    needs_information: 'needs_information',
  } as const
  const status = statusMap[input.action]
  const updated = await prisma.medicineInfoReport.update({
    where: { id: row.id },
    data: {
      status,
      reviewerId: input.reviewerId,
      resolutionNotes: input.notes?.trim() || '',
      resolvedAt: status === 'resolved' || status === 'rejected' ? new Date() : null,
    },
  })
  await writeAudit({
    actorId: input.reviewerId,
    action: `medicine_info_report.${input.action}`,
    detail: `Report ${row.id} → ${status}`,
    meta: { reportId: row.id },
  })
  await notifyCustomer({
    customerId: row.customerId,
    type: 'scanner_report_status',
    title: 'Medicine information report update',
    body: `Your report is now ${status.replace(/_/g, ' ')}.`,
    data: { reportId: row.id, status },
  })
  return updated
}

export async function createScannerAssistance(input: {
  customerId: string
  question: string
  context?: string
  storeId?: string
  productId?: string
  medicineId?: string
  pendingMedicineId?: string
  scanHistoryId?: string
}) {
  const question = input.question.trim()
  if (question.length < 3) throw new HttpError(400, 'Enter your question for the pharmacist')

  const threadPayload = await getCustomerThreadForCustomer(input.customerId, input.storeId)
  const threadId = threadPayload.thread.id
  const contextBits = [
    input.context?.trim(),
    input.productId ? `productId=${input.productId}` : '',
    input.medicineId ? `medicineId=${input.medicineId}` : '',
    input.pendingMedicineId ? `pendingMedicineId=${input.pendingMedicineId}` : '',
    input.scanHistoryId ? `scanHistoryId=${input.scanHistoryId}` : '',
  ]
    .filter(Boolean)
    .join('\n')

  await sendCustomerMessage({
    customerId: input.customerId,
    storeId: input.storeId,
    text: `[Scan assistance] ${question}${contextBits ? `\n\nContext:\n${contextBits}` : ''}`,
  })

  const request = await prisma.scannerAssistanceRequest.create({
    data: {
      customerId: input.customerId,
      question,
      context: contextBits,
      storeId: input.storeId || null,
      threadId,
      productId: input.productId || null,
      medicineId: input.medicineId || null,
      pendingMedicineId: input.pendingMedicineId || null,
      scanHistoryId: input.scanHistoryId || null,
      status: 'open',
    },
  })

  await writeAudit({
    actorId: input.customerId,
    storeId: input.storeId,
    action: 'scanner_assistance.create',
    detail: `Scanner assistance request ${request.id}`,
    meta: { requestId: request.id, threadId },
  })

  await prisma.notice.create({
    data: {
      title: 'Scanner pharmacist assistance',
      body: question.slice(0, 160),
      at: new Date().toISOString(),
      page: 'messages',
      storeId: input.storeId || null,
      kind: 'scanner_assistance',
    },
  })

  return { request, threadId }
}

export async function updateScannerAssistance(input: {
  id: string
  actorId: string
  status: 'assigned' | 'in_progress' | 'waiting_customer' | 'resolved' | 'closed'
  notes?: string
  assignToSelf?: boolean
}) {
  const row = await prisma.scannerAssistanceRequest.findUnique({ where: { id: input.id } })
  if (!row) throw new HttpError(404, 'Assistance request not found')
  const updated = await prisma.scannerAssistanceRequest.update({
    where: { id: row.id },
    data: {
      status: input.status,
      assignedToId: input.assignToSelf ? input.actorId : row.assignedToId,
      resolutionNotes: input.notes?.trim() || row.resolutionNotes,
      resolvedAt: input.status === 'resolved' || input.status === 'closed' ? new Date() : row.resolvedAt,
    },
  })
  await writeAudit({
    actorId: input.actorId,
    storeId: row.storeId,
    action: `scanner_assistance.${input.status}`,
    detail: `Assistance ${row.id} → ${input.status}`,
    meta: { requestId: row.id },
  })
  await notifyCustomer({
    customerId: row.customerId,
    type: 'scanner_assistance_status',
    title: 'Pharmacist assistance update',
    body: `Your scan assistance request is now ${input.status.replace(/_/g, ' ')}.`,
    data: { requestId: row.id, status: input.status },
  })
  return updated
}
