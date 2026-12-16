import { createHash, randomBytes } from 'node:crypto'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { isCodPaymentLabel } from './cod.js'
import { dec, money } from './money.js'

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
    },
    orderBy: { codCollectedAt: 'desc' },
    take: 100,
  })

  const eligible = []
  const submitted = []
  let unsubmittedTotal = 0

  for (const order of orders) {
    if (!isCodPaymentLabel(order.paymentLabel)) continue
    const collected = money(order.codCollectedAmount!)
    const row = {
      orderNumber: order.number,
      orderId: order.id,
      collectedAmount: collected,
      collectedAt: order.codCollectedAt!.toISOString(),
      customerName: order.customer.name,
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

  return {
    unsubmittedTotal: Math.round(unsubmittedTotal * 100) / 100,
    eligible,
    submitted,
  }
}

export async function createCodCashSubmission(input: {
  riderId: string
  storeId: string
  orderNumbers: string[]
  note?: string
}) {
  const numbers = [...new Set(input.orderNumbers.map((n) => n.trim()).filter(Boolean))]
  if (!numbers.length) throw new HttpError(400, 'Select at least one collected COD order')

  return prisma.$transaction(async (tx) => {
    const orders = await tx.order.findMany({
      where: {
        number: { in: numbers },
        riderId: input.riderId,
        storeId: input.storeId,
        status: 'delivered',
        codCollectedAt: { not: null },
        codCollectedAmount: { not: null },
      },
      include: { codSubmissionItem: true },
    })

    if (orders.length !== numbers.length) {
      throw new HttpError(400, 'One or more orders are not eligible for COD cash submission')
    }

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
    const submission = await tx.codCashSubmission.create({
      data: {
        reference,
        riderId: input.riderId,
        storeId: input.storeId,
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

    return mapSubmission(submission)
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
    const submission = await tx.codCashSubmission.findUnique({
      where: { id: input.submissionId },
      include: { reconciliation: true, items: true },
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
  })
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
