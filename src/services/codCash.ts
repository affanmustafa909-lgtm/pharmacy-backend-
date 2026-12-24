import { createHash, randomBytes } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { isCodPaymentLabel } from './cod.js'
import { dec, money } from './money.js'
import { canApproveCodSettlement, canCreateCodSettlement, sameCodSettlementAmounts, type CodSettlementAmounts } from './codSettlementPolicy.js'
import { pakistanDateKey, pakistanDayStartUtc, pakistanDayEndUtc } from './riderWorkingHours.js'

type CodTransaction = Prisma.TransactionClient

// Every COD mutation and settlement read/write takes the same rider row lock.
// PostgreSQL releases it when the transaction ends.
export async function lockCodRider(tx: CodTransaction, riderId: string) {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM "Rider" WHERE id = ${riderId} FOR UPDATE`
  if (!rows.length) throw new HttpError(404, 'Rider not found')
}

export function withCodRiderLock<T>(riderId: string, work: (tx: CodTransaction) => Promise<T>) {
  return prisma.$transaction(async (tx) => {
    await lockCodRider(tx, riderId)
    return work(tx)
  }, { isolationLevel: 'ReadCommitted', maxWait: 10000, timeout: 15000 })
}

function submissionReference() {
  const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '')
  const rand = randomBytes(3).toString('hex').toUpperCase()
  return `COD-${stamp}-${rand}`
}

export async function listRiderCodWallet(riderId: string) {
  const orders = await prisma.order.findMany({
    where: {
      riderId,
      status: 'delivered',
      codCollectedAt: { not: null },
      codCollectedAmount: { not: null },
    },
    include: {
      codSubmissionItem: { select: { submissionId: true } },
      customer: { select: { name: true } },
      store: { select: { id: true, name: true } },
    },
    orderBy: { codCollectedAt: 'desc' },
  })

  const [allSubmissions, rider] = await Promise.all([
    prisma.codCashSubmission.findMany({
      where: { riderId },
      select: { amount: true, status: true, reconciliation: { select: { verifiedAmount: true } } },
    }),
    prisma.rider.findUnique({ where: { id: riderId }, select: { store: { select: { id: true, name: true } } } }),
  ])

  const eligible = []
  const submitted = []
  let unsubmittedTotal = 0
  let totalCollected = 0

  for (const order of orders) {
    if (!isCodPaymentLabel(order.paymentLabel)) continue
    const collected = money(order.codCollectedAmount!)
    totalCollected += collected
    const row = {
      orderNumber: order.number,
      orderId: order.id,
      collectedAmount: collected,
      collectedAt: order.codCollectedAt!.toISOString(),
      customerName: order.customer.name,
      storeId: order.store.id,
      storeName: order.store.name,
      note: order.codCollectionNote || '',
      submissionId: order.codSubmissionItem?.submissionId ?? null,
    }
    if (order.codSubmissionItem) {
      submitted.push(row)
    } else {
      eligible.push(row)
      unsubmittedTotal += collected
    }
  }

  let submittedPending = 0
  let reconciledTotal = 0
  for (const sub of allSubmissions) {
    if (sub.status === 'pending') submittedPending += money(sub.amount)
    if (sub.status === 'reconciled') {
      reconciledTotal += sub.reconciliation ? money(sub.reconciliation.verifiedAmount) : money(sub.amount)
    }
  }

  return {
    stores: [...new Map([
      ...(rider?.store ? [[rider.store.id, rider.store] as const] : []),
      ...orders.map((order) => [order.store.id, order.store] as const),
    ]).values()],
    totalCollected: Math.round(totalCollected * 100) / 100,
    submittedPending: Math.round(submittedPending * 100) / 100,
    reconciledTotal: Math.round(reconciledTotal * 100) / 100,
    unsubmittedTotal: Math.round(unsubmittedTotal * 100) / 100,
    eligible,
    submitted,
  }
}

// A rider may retain cash from a pharmacy after their assigned pharmacy changes.
export async function resolveRiderCodStore(riderId: string, assignedStoreId: string | null, requested?: string) {
  const storeId = requested || assignedStoreId
  if (!storeId) throw new HttpError(400, 'Select a pharmacy for COD settlement')
  if (storeId === assignedStoreId) return storeId
  const [orders, settlements] = await Promise.all([
    prisma.order.count({ where: { riderId, storeId, codCollectedAt: { not: null } } }),
    prisma.codDailySettlement.count({ where: { riderId, storeId } }),
  ])
  if (!orders && !settlements) throw new HttpError(404, 'No COD activity for this pharmacy')
  return storeId
}

export async function createCodCashSubmission(input: {
  riderId: string
  storeId?: string
  orderNumbers: string[]
  note?: string
}) {
  const numbers = [...new Set(input.orderNumbers.map((n) => n.trim()).filter(Boolean))]
  if (!numbers.length) throw new HttpError(400, 'Select at least one collected COD order')

  return withCodRiderLock(input.riderId, async (tx) => {
    const orders = await tx.order.findMany({
      where: {
        number: { in: numbers },
        riderId: input.riderId,
        ...(input.storeId ? { storeId: input.storeId } : {}),
        status: 'delivered',
        codCollectedAt: { not: null },
        codCollectedAmount: { not: null },
      },
      include: { codSubmissionItem: true },
    })

    if (orders.length !== numbers.length) {
      throw new HttpError(400, 'One or more orders are not eligible for COD cash submission')
    }
    const storeIds = new Set(orders.map((order) => order.storeId))
    if (storeIds.size !== 1) throw new HttpError(400, 'Submit cash separately for each pharmacy')
    const businessDays = new Set(orders.map((order) => localDateKey(order.codCollectedAt!)))
    if (businessDays.size !== 1) throw new HttpError(400, 'Submit cash separately for each business day')
    const storeId = orders[0].storeId

    let total = 0
    for (const order of orders) {
      if (!isCodPaymentLabel(order.paymentLabel)) {
        throw new HttpError(400, `${order.number} is not a COD order`)
      }
      if (order.codSubmissionItem) {
        throw new HttpError(409, `${order.number} was already included in a cash submission`, 'COD_ALREADY_SUBMITTED')
      }
      total += money(order.codCollectedAmount!)
    }

    const reference = submissionReference()
    try {
      const submission = await tx.codCashSubmission.create({
        data: {
          reference,
          riderId: input.riderId,
          storeId,
          amount: dec(Math.round(total * 100) / 100),
          note: input.note?.trim() || '',
          status: 'pending',
          items: {
            create: orders.map((order) => ({
              orderId: order.id,
              orderNumber: order.number,
              collectedAmount: order.codCollectedAmount!,
            })),
          },
        },
        include: {
          items: true,
          rider: { select: { id: true, name: true } },
        },
      })

      for (const day of new Set(orders.map((order) => localDateKey(order.codCollectedAt!)))) {
        await refreshCodSettlementSnapshot(tx, input.riderId, storeId, day)
      }
      return mapSubmission(submission)
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'P2002') {
        throw new HttpError(409, 'One or more orders were already submitted for COD cash', 'COD_ALREADY_SUBMITTED')
      }
      throw err
    }
  })
}

export async function listRiderSubmissions(riderId: string) {
  const rows = await prisma.codCashSubmission.findMany({
    where: { riderId },
    include: {
      items: true,
      reconciliation: true,
      rider: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
  })
  return rows.map(mapSubmission)
}

export async function listAdminCodSubmissions(storeIds: string[] | null) {
  const rows = await prisma.codCashSubmission.findMany({
    where: storeIds ? { storeId: { in: storeIds } } : {},
    include: {
      items: true,
      reconciliation: {
        include: { admin: { select: { id: true, name: true, email: true } } },
      },
      rider: { select: { id: true, name: true, phone: true } },
      store: { select: { id: true, name: true } },
    },
    orderBy: { createdAt: 'desc' },
    take: 100,
  })
  return rows.map((row) => ({
    ...mapSubmission(row),
    storeId: row.storeId,
    storeName: row.store.name,
    riderPhone: row.rider.phone,
    reconciliation: row.reconciliation
      ? {
          id: row.reconciliation.id,
          status: row.reconciliation.status,
          verifiedAmount: money(row.reconciliation.verifiedAmount),
          discrepancy: money(row.reconciliation.discrepancy),
          note: row.reconciliation.note,
          adminName: row.reconciliation.admin.name,
          adminId: row.reconciliation.adminId,
          createdAt: row.reconciliation.createdAt.toISOString(),
        }
      : null,
  }))
}

export async function reconcileCodSubmission(input: {
  submissionId: string
  adminId: string
  verifiedAmount: number
  note?: string
  action?: 'reconcile' | 'reject'
  allowedStoreIds: string[] | null
}) {
  return prisma.$transaction(async (tx) => {
    const initial = await tx.codCashSubmission.findUnique({ where: { id: input.submissionId }, select: { riderId: true } })
    if (!initial) throw new HttpError(404, 'COD submission not found')
    await lockCodRider(tx, initial.riderId)
    const submission = await tx.codCashSubmission.findUnique({
      where: { id: input.submissionId },
      include: { reconciliation: true, items: { include: { order: { select: { codCollectedAt: true } } } } },
    })
    if (!submission) throw new HttpError(404, 'COD submission not found')
    if (input.allowedStoreIds && !input.allowedStoreIds.includes(submission.storeId)) {
      throw new HttpError(403, 'You cannot reconcile submissions for this pharmacy')
    }
    if (submission.reconciliation || submission.status !== 'pending') {
      throw new HttpError(409, 'This submission was already reconciled', 'COD_ALREADY_RECONCILED')
    }

    const submitted = money(submission.amount)
    const verified = Math.round(input.verifiedAmount * 100) / 100
    if (!Number.isFinite(verified) || verified < 0) {
      throw new HttpError(400, 'Enter a valid verified amount')
    }

    const action = input.action ?? 'reconcile'
    if (action === 'reject') {
      if (!input.note?.trim()) {
        throw new HttpError(400, 'Provide a rejection reason')
      }
      const locked = await tx.codCashSubmission.updateMany({
        where: { id: submission.id, status: 'pending' },
        data: { status: 'rejected' },
      })
      if (locked.count !== 1) {
        throw new HttpError(409, 'This submission was already reconciled', 'COD_ALREADY_RECONCILED')
      }
      const orderNumbers = submission.items.map((item) => item.orderNumber)
      // Free orders so the rider can rebuild a corrected cash bag; keep submission + reconciliation audit.
      await tx.codCashSubmissionItem.deleteMany({ where: { submissionId: submission.id } })
      const reconciliation = await tx.codReconciliation.create({
        data: {
          submissionId: submission.id,
          adminId: input.adminId,
          verifiedAmount: dec(verified),
          discrepancy: dec(Math.round((verified - submitted) * 100) / 100),
          status: 'rejected',
          note: input.note.trim(),
        },
        include: { admin: { select: { id: true, name: true } } },
      })
      for (const day of new Set(submission.items.flatMap((item) => item.order.codCollectedAt ? [localDateKey(item.order.codCollectedAt)] : []))) {
        await refreshCodSettlementSnapshot(tx, submission.riderId, submission.storeId, day)
      }
      return {
        id: submission.id,
        reference: submission.reference,
        amountSubmitted: submitted,
        amountVerified: verified,
        discrepancy: money(reconciliation.discrepancy),
        status: reconciliation.status,
        outstanding: submitted,
        note: reconciliation.note,
        reconciledAt: reconciliation.createdAt.toISOString(),
        adminName: reconciliation.admin.name,
        orderNumbers,
      }
    }

    const discrepancy = Math.round((verified - submitted) * 100) / 100
    const reconStatus = Math.abs(discrepancy) < 0.01 ? 'matched' : 'discrepancy'

    const locked = await tx.codCashSubmission.updateMany({
      where: { id: submission.id, status: 'pending' },
      data: { status: 'reconciled' },
    })
    if (locked.count !== 1) {
      throw new HttpError(409, 'This submission was already reconciled', 'COD_ALREADY_RECONCILED')
    }

    const reconciliation = await tx.codReconciliation.create({
      data: {
        submissionId: submission.id,
        adminId: input.adminId,
        verifiedAmount: dec(verified),
        discrepancy: dec(discrepancy),
        status: reconStatus,
        note: input.note?.trim() || '',
      },
      include: { admin: { select: { id: true, name: true } } },
    })

    for (const day of new Set(submission.items.flatMap((item) => item.order.codCollectedAt ? [localDateKey(item.order.codCollectedAt)] : []))) {
      await refreshCodSettlementSnapshot(tx, submission.riderId, submission.storeId, day)
    }
    return {
      id: submission.id,
      reference: submission.reference,
      amountSubmitted: submitted,
      amountVerified: verified,
      discrepancy,
      status: reconciliation.status,
      outstanding: Math.round((submitted - verified) * 100) / 100,
      note: reconciliation.note,
      reconciledAt: reconciliation.createdAt.toISOString(),
      adminName: reconciliation.admin.name,
      orderNumbers: submission.items.map((item) => item.orderNumber),
    }
  }, { isolationLevel: 'ReadCommitted', maxWait: 10000, timeout: 15000 })
}

function mapSubmission(row: {
  id: string
  reference: string
  amount: { toString(): string } | number
  status: string
  note: string
  createdAt: Date
  rider: { id: string; name: string }
  items: Array<{ orderNumber: string; collectedAmount: { toString(): string } | number }>
  reconciliation?: { status: string } | null
}) {
  const amount = money(row.amount as never)
  return {
    id: row.id,
    reference: row.reference,
    riderId: row.rider.id,
    riderName: row.rider.name,
    amount,
    status: row.status,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
    orderNumbers: row.items.map((item) => item.orderNumber),
    itemCount: row.items.length,
    outstanding: row.status === 'pending' ? amount : 0,
  }
}

/** Deterministic idempotency helper for tests / clients. */
export function hashOrderSet(orderNumbers: string[]) {
  return createHash('sha256').update([...orderNumbers].sort().join('|')).digest('hex').slice(0, 16)
}

function localDateKey(date = new Date()) {
  return pakistanDateKey(date)
}

function dayBounds(dateStr?: string) {
  const key = dateStr ?? localDateKey()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(key) || !Number.isFinite(pakistanDayStartUtc(key).getTime()) ||
    localDateKey(pakistanDayStartUtc(key)) !== key) {
    throw new HttpError(400, 'Enter a valid business date')
  }
  return {
    key,
    from: pakistanDayStartUtc(key),
    to: new Date(pakistanDayEndUtc(key).getTime() - 1),
  }
}

export async function getRiderDailySettlementPreview(riderId: string, storeId: string, dateStr?: string) {
  return withCodRiderLock(riderId, (tx) => readCodSettlementPreview(tx, riderId, storeId, dateStr))
}

async function readCodSettlementPreview(tx: CodTransaction, riderId: string, storeId: string, dateStr?: string) {
  const { key, from, to } = dayBounds(dateStr)
  const [orders, submissions, shift, existing] = await Promise.all([
    tx.order.findMany({
      where: {
        riderId,
        storeId,
        status: 'delivered',
        codCollectedAt: { gte: from, lte: to },
      },
      select: {
        paymentLabel: true,
        codExpectedAmount: true,
        codCollectedAmount: true,
        total: true,
        codSubmissionItem: { select: { submissionId: true } },
      },
    }),
    tx.codCashSubmission.findMany({
      where: {
        riderId,
        storeId,
        items: { some: { order: { codCollectedAt: { gte: from, lte: to } } } },
        status: { in: ['pending', 'reconciled'] },
      },
      include: { reconciliation: true, items: { include: { order: { select: { codCollectedAt: true } } } } },
    }),
    tx.riderDutyShift.findFirst({
      where: { riderId, storeId, startedAt: { gte: from, lte: to } },
      orderBy: { startedAt: 'desc' },
      select: { id: true },
    }),
    tx.codDailySettlement.findUnique({
      where: { riderId_storeId_settlementDate: { riderId, storeId, settlementDate: key } },
      include: {
        rider: { select: { id: true, name: true } },
        store: { select: { id: true, name: true } },
        reviewedBy: { select: { id: true, name: true } },
      },
    }),
  ])

  let expectedCod = 0
  let collectedCod = 0
  let orderCount = 0
  for (const o of orders) {
    if (!isCodPaymentLabel(o.paymentLabel)) continue
    orderCount += 1
    expectedCod += o.codExpectedAmount != null ? money(o.codExpectedAmount) : money(o.total)
    collectedCod += o.codCollectedAmount != null ? money(o.codCollectedAmount) : 0
  }

  let submittedCash = 0
  let reconciledCash = 0
  let discrepancyTotal = 0
  let pendingSubmissionCount = 0
  let unmatchedSubmissionCount = 0
  for (const s of submissions) {
    const dayItems = s.items.filter((item) => item.order.codCollectedAt && item.order.codCollectedAt >= from && item.order.codCollectedAt <= to)
    const dayAmount = dayItems.reduce((sum, item) => sum + money(item.collectedAmount), 0)
    submittedCash += dayAmount
    if (s.status === 'pending') pendingSubmissionCount += 1
    if (s.status === 'reconciled') {
      const matched = s.reconciliation?.status === 'matched' &&
        Math.round(money(s.reconciliation.verifiedAmount) * 100) === Math.round(money(s.amount) * 100)
      if (matched) reconciledCash += dayAmount
      else {
        unmatchedSubmissionCount += 1
        // A short handover spanning multiple collection dates cannot be allocated safely.
        if (s.reconciliation && dayItems.length === s.items.length) {
          reconciledCash += money(s.reconciliation.verifiedAmount)
          discrepancyTotal += money(s.reconciliation.discrepancy)
        }
      }
    }
  }

  const round2 = (v: number) => Math.round(v * 100) / 100
  const remainingCash = round2(Math.max(0, collectedCod - submittedCash))

  return {
    settlementDate: key,
    storeId,
    shiftId: shift?.id ?? null,
    orderCount,
    pendingSubmissionCount,
    unmatchedSubmissionCount,
    expectedCod: round2(expectedCod),
    collectedCod: round2(collectedCod),
    submittedCash: round2(submittedCash),
    reconciledCash: round2(reconciledCash),
    remainingCash,
    discrepancyTotal: round2(discrepancyTotal),
    existingSettlement: existing ? mapDailySettlement(existing) : null,
  }
}

function settlementAmounts(row: {
  expectedCod: Prisma.Decimal; collectedCod: Prisma.Decimal; submittedCash: Prisma.Decimal
  reconciledCash: Prisma.Decimal; remainingCash: Prisma.Decimal; discrepancyTotal: Prisma.Decimal; orderCount: number
}): CodSettlementAmounts {
  return {
    expectedCod: money(row.expectedCod), collectedCod: money(row.collectedCod),
    submittedCash: money(row.submittedCash), reconciledCash: money(row.reconciledCash),
    remainingCash: money(row.remainingCash), discrepancyTotal: money(row.discrepancyTotal), orderCount: row.orderCount,
  }
}

function settlementAmountData(amounts: CodSettlementAmounts) {
  return {
    expectedCod: dec(amounts.expectedCod), collectedCod: dec(amounts.collectedCod),
    submittedCash: dec(amounts.submittedCash), reconciledCash: dec(amounts.reconciledCash),
    remainingCash: dec(amounts.remainingCash), discrepancyTotal: dec(amounts.discrepancyTotal), orderCount: amounts.orderCount,
  }
}

// Called under the rider lock after a cash mutation. An approved snapshot that
// changes must be reviewed again. Rejected snapshots remain historical records.
export async function refreshCodSettlementSnapshot(tx: CodTransaction, riderId: string, storeId: string, day: string | Date) {
  const date = typeof day === 'string' ? day : localDateKey(day)
  const existing = await tx.codDailySettlement.findUnique({ where: { riderId_storeId_settlementDate: { riderId, storeId, settlementDate: date } } })
  if (!existing || existing.status === 'rejected') return
  const preview = await readCodSettlementPreview(tx, riderId, existing.storeId, date)
  if (sameCodSettlementAmounts(settlementAmounts(existing), preview)) return
  await tx.codDailySettlement.update({
    where: { id: existing.id },
    data: {
      ...settlementAmountData(preview), status: 'submitted',
      reviewNote: 'Cash data changed. Review the refreshed settlement before approval.',
      reviewedById: null, reviewedAt: null,
    },
  })
}

export async function createRiderDailySettlement(input: {
  riderId: string
  storeId: string
  dateStr?: string
  note?: string
}) {
  return withCodRiderLock(input.riderId, async (tx) => {
  const preview = await readCodSettlementPreview(tx, input.riderId, input.storeId, input.dateStr)
  if (preview.existingSettlement) {
    throw new HttpError(
      409,
      `Daily settlement for ${preview.settlementDate} was already submitted`,
      'SETTLEMENT_ALREADY_CLOSED',
    )
  }
  if (!canCreateCodSettlement(preview)) {
    throw new HttpError(409, 'Submit all collected cash before closing the daily settlement', 'SETTLEMENT_CASH_OUTSTANDING')
  }

  const reference = `SET-${preview.settlementDate.replaceAll('-', '')}-${randomBytes(3).toString('hex').toUpperCase()}`
  try {
    const created = await tx.codDailySettlement.create({
      data: {
        reference,
        riderId: input.riderId,
        storeId: input.storeId,
        settlementDate: preview.settlementDate,
        shiftId: preview.shiftId,
        expectedCod: dec(preview.expectedCod),
        collectedCod: dec(preview.collectedCod),
        submittedCash: dec(preview.submittedCash),
        reconciledCash: dec(preview.reconciledCash),
        remainingCash: dec(preview.remainingCash),
        discrepancyTotal: dec(preview.discrepancyTotal),
        orderCount: preview.orderCount,
        status: 'submitted',
        note: input.note?.trim() || '',
      },
      include: {
        rider: { select: { id: true, name: true } },
        store: { select: { id: true, name: true } },
        reviewedBy: { select: { id: true, name: true } },
      },
    })
    return mapDailySettlement(created)
  } catch (err: unknown) {
    if ((err as { code?: string })?.code === 'P2002') {
      throw new HttpError(
        409,
        `Daily settlement for ${preview.settlementDate} was already submitted`,
        'SETTLEMENT_ALREADY_CLOSED',
      )
    }
    throw err
  }
  })
}

export async function listRiderDailySettlements(riderId: string) {
  const rows = await prisma.codDailySettlement.findMany({
    where: { riderId },
    include: {
      rider: { select: { id: true, name: true } },
      store: { select: { id: true, name: true } },
      reviewedBy: { select: { id: true, name: true } },
    },
    orderBy: { settlementDate: 'desc' },
    take: 30,
  })
  return rows.map(mapDailySettlement)
}

export async function listAdminDailySettlements(storeIds: string[] | null) {
  const rows = await prisma.codDailySettlement.findMany({
    where: storeIds ? { storeId: { in: storeIds } } : {},
    include: {
      rider: { select: { id: true, name: true } },
      store: { select: { id: true, name: true } },
      reviewedBy: { select: { id: true, name: true } },
    },
    orderBy: [{ settlementDate: 'desc' }, { createdAt: 'desc' }],
    take: 100,
  })
  return rows.map(mapDailySettlement)
}

export async function reviewAdminDailySettlement(input: {
  settlementId: string
  adminId: string
  action: 'approve' | 'reject'
  note?: string
  allowedStoreIds: string[] | null
}) {
  const result = await prisma.$transaction(async (tx) => {
    const initial = await tx.codDailySettlement.findUnique({ where: { id: input.settlementId }, select: { riderId: true } })
    if (!initial) throw new HttpError(404, 'Daily settlement not found')
    await lockCodRider(tx, initial.riderId)
    const existing = await tx.codDailySettlement.findUnique({ where: { id: input.settlementId } })
    if (!existing) throw new HttpError(404, 'Daily settlement not found')
    if (input.allowedStoreIds && !input.allowedStoreIds.includes(existing.storeId)) {
      throw new HttpError(403, 'You cannot review settlements for this pharmacy')
    }
    if (existing.status !== 'submitted') {
      throw new HttpError(409, 'This daily settlement was already reviewed', 'SETTLEMENT_ALREADY_REVIEWED')
    }
    if (input.action === 'reject' && (!input.note?.trim() || input.note.trim().length < 3)) {
      throw new HttpError(400, 'Provide a rejection note (at least 3 characters)')
    }

    if (input.action === 'approve') {
      const preview = await readCodSettlementPreview(tx, existing.riderId, existing.storeId, existing.settlementDate)
      if (!sameCodSettlementAmounts(settlementAmounts(existing), preview)) {
        await refreshCodSettlementSnapshot(tx, existing.riderId, existing.storeId, existing.settlementDate)
        return { stale: true as const }
      }
      if (!canApproveCodSettlement(preview, preview.pendingSubmissionCount, preview.unmatchedSubmissionCount)) {
        throw new HttpError(409, 'All collected cash must be reconciled and matched before approval', 'SETTLEMENT_RECONCILIATION_REQUIRED')
      }
    }

    const nextStatus = input.action === 'approve' ? 'approved' : 'rejected'
    const locked = await tx.codDailySettlement.updateMany({
      where: { id: existing.id, status: 'submitted' },
      data: {
        status: nextStatus,
        reviewNote: input.note?.trim() || '',
        reviewedById: input.adminId,
        reviewedAt: new Date(),
      },
    })
    if (locked.count !== 1) {
      throw new HttpError(409, 'This daily settlement was already reviewed', 'SETTLEMENT_ALREADY_REVIEWED')
    }
    const updated = await tx.codDailySettlement.findUniqueOrThrow({
      where: { id: existing.id },
      include: {
        rider: { select: { id: true, name: true } },
        store: { select: { id: true, name: true } },
        reviewedBy: { select: { id: true, name: true } },
      },
    })
    return { stale: false as const, settlement: mapDailySettlement(updated) }
  }, { isolationLevel: 'ReadCommitted', maxWait: 10000, timeout: 15000 })
  if (result.stale) throw new HttpError(409, 'Settlement amounts changed. Refresh and review again.', 'SETTLEMENT_SNAPSHOT_CHANGED')
  return result.settlement
}

function mapDailySettlement(row: {
  id: string
  reference: string
  riderId: string
  storeId: string
  settlementDate: string
  shiftId: string | null
  expectedCod: { toString(): string } | number
  collectedCod: { toString(): string } | number
  submittedCash: { toString(): string } | number
  reconciledCash: { toString(): string } | number
  remainingCash: { toString(): string } | number
  discrepancyTotal: { toString(): string } | number
  orderCount: number
  status: string
  note: string
  reviewNote: string
  reviewedAt: Date | null
  createdAt: Date
  rider?: { id: string; name: string } | null
  store?: { id: string; name: string } | null
  reviewedBy?: { id: string; name: string } | null
}) {
  return {
    id: row.id,
    reference: row.reference,
    riderId: row.riderId,
    riderName: row.rider?.name ?? '',
    storeId: row.storeId,
    storeName: row.store?.name ?? '',
    settlementDate: row.settlementDate,
    shiftId: row.shiftId,
    expectedCod: money(row.expectedCod as never),
    collectedCod: money(row.collectedCod as never),
    submittedCash: money(row.submittedCash as never),
    reconciledCash: money(row.reconciledCash as never),
    remainingCash: money(row.remainingCash as never),
    discrepancyTotal: money(row.discrepancyTotal as never),
    orderCount: row.orderCount,
    status: row.status,
    note: row.note,
    reviewNote: row.reviewNote,
    reviewedByName: row.reviewedBy?.name ?? null,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  }
}
