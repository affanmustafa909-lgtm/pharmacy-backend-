import { Prisma, type RiderLedgerKind, type RiderLedgerStatus, type RiderPayMode } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { money } from './money.js'

const GLOBAL_DEFAULT_RULE_ID = 'rider-pay-rule-global-default'

function dec(n: number) {
  return new Prisma.Decimal(Math.round(n * 100) / 100)
}

function signedAmount(kind: RiderLedgerKind, amount: number) {
  if (kind === 'deduction') return -Math.abs(amount)
  return Math.abs(amount)
}

/** Ensure a global default rule exists (100% of delivery fee). */
export async function ensureDefaultPayRule() {
  await prisma.riderPayRule.upsert({
    where: { id: GLOBAL_DEFAULT_RULE_ID },
    create: {
      id: GLOBAL_DEFAULT_RULE_ID,
      mode: 'percent_delivery_fee',
      value: dec(100),
      active: true,
      note: 'Default: rider earns 100% of delivery fee',
    },
    update: {},
  })
}

export async function resolvePayRule(riderId: string, storeId: string | null) {
  await ensureDefaultPayRule()
  const riderRule = await prisma.riderPayRule.findFirst({
    where: { riderId, active: true },
    orderBy: { updatedAt: 'desc' },
  })
  if (riderRule) return riderRule
  if (storeId) {
    const storeRule = await prisma.riderPayRule.findFirst({
      where: { storeId, riderId: null, active: true },
      orderBy: { updatedAt: 'desc' },
    })
    if (storeRule) return storeRule
  }
  const global = await prisma.riderPayRule.findFirst({
    where: { storeId: null, riderId: null, active: true },
    orderBy: { updatedAt: 'desc' },
  })
  if (!global) throw new Error('No rider pay rule configured')
  return global
}

export function computeEarningAmount(
  mode: RiderPayMode,
  value: number,
  deliveryFee: number,
): number {
  if (mode === 'flat_per_delivery') return Math.round(Math.max(0, value) * 100) / 100
  const pct = Math.min(100, Math.max(0, value))
  return Math.round(Math.max(0, deliveryFee) * (pct / 100) * 100) / 100
}

/** Accrue a pending earning row for a delivered order (idempotent). */
export async function accrueEarningForDelivery(input: {
  riderId: string
  storeId: string | null
  orderId: string
  orderNumber: string
  deliveryFee: number
  occurredAt?: Date
}) {
  const existing = await prisma.riderLedgerEntry.findUnique({
    where: { orderId: input.orderId },
  })
  if (existing) return existing

  const rule = await resolvePayRule(input.riderId, input.storeId)
  const amount = computeEarningAmount(rule.mode, money(rule.value), input.deliveryFee)
  if (amount <= 0) return null

  try {
    return await prisma.riderLedgerEntry.create({
      data: {
        riderId: input.riderId,
        storeId: input.storeId,
        orderId: input.orderId,
        orderNumber: input.orderNumber,
        kind: 'earning',
        status: 'pending',
        amount: dec(amount),
        note:
          rule.mode === 'flat_per_delivery'
            ? `Flat delivery pay (${money(rule.value)})`
            : `${money(rule.value)}% of delivery fee (${input.deliveryFee})`,
        occurredAt: input.occurredAt ?? new Date(),
      },
    })
  } catch (err) {
    // Concurrent deliver / sync race — unique on orderId.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return prisma.riderLedgerEntry.findUnique({ where: { orderId: input.orderId } })
    }
    throw err
  }
}

/** Backfill missing earning rows for already-delivered trips. */
export async function syncMissingEarnings(riderId: string) {
  const existing = await prisma.riderLedgerEntry.findMany({
    where: { riderId, kind: 'earning', orderId: { not: null } },
    select: { orderId: true },
  })
  const have = new Set(existing.map((row) => row.orderId).filter(Boolean) as string[])

  const orders = await prisma.order.findMany({
    where: {
      riderId,
      status: 'delivered',
      deliveryType: { not: 'pickup' },
      ...(have.size ? { id: { notIn: [...have] } } : {}),
    },
    select: {
      id: true,
      number: true,
      storeId: true,
      deliveryCharge: true,
      deliveredAt: true,
    },
    take: 500,
    orderBy: { deliveredAt: 'desc' },
  })

  for (const order of orders) {
    await accrueEarningForDelivery({
      riderId,
      storeId: order.storeId,
      orderId: order.id,
      orderNumber: order.number,
      deliveryFee: money(order.deliveryCharge),
      occurredAt: order.deliveredAt ?? undefined,
    })
  }
}

function netOf(rows: Array<{ kind: RiderLedgerKind; amount: Prisma.Decimal | number }>) {
  return (
    Math.round(
      rows.reduce((sum, row) => sum + signedAmount(row.kind, money(row.amount)), 0) * 100,
    ) / 100
  )
}

export async function summarizeRiderLedger(
  riderId: string,
  from: Date | null,
  to: Date | null,
) {
  await syncMissingEarnings(riderId)

  const occurredAt =
    from || to
      ? {
          ...(from ? { gte: from } : {}),
          ...(to ? { lte: to } : {}),
        }
      : undefined

  const entries = await prisma.riderLedgerEntry.findMany({
    where: {
      riderId,
      status: { in: ['pending', 'paid'] },
      ...(occurredAt ? { occurredAt } : {}),
    },
    orderBy: { occurredAt: 'desc' },
  })

  const pendingRows = entries.filter((row) => row.status === 'pending')
  const paidRows = entries.filter((row) => row.status === 'paid')

  const pendingPayout = netOf(pendingRows)
  const paidAmount = netOf(paidRows)
  const netEarnings = Math.round((pendingPayout + paidAmount) * 100) / 100

  const byOrder = new Map<string, RiderLedgerStatus>()
  for (const row of entries) {
    if (row.orderId && row.kind === 'earning') byOrder.set(row.orderId, row.status)
  }

  return {
    payoutRulesConfigured: true,
    bonusesSupported: true,
    deductionsSupported: true,
    netEarnings,
    pendingPayout: Math.max(0, pendingPayout),
    paidAmount: Math.max(0, paidAmount),
    bonuses: Math.round(
      entries
        .filter((row) => row.kind === 'bonus')
        .reduce((sum, row) => sum + money(row.amount), 0) * 100,
    ) / 100,
    deductions: Math.round(
      entries
        .filter((row) => row.kind === 'deduction')
        .reduce((sum, row) => sum + money(row.amount), 0) * 100,
    ) / 100,
    missingRequirements: [] as string[],
    orderStatusByOrderId: byOrder,
    entries: entries.map((row) => ({
      id: row.id,
      kind: row.kind,
      status: row.status,
      amount: money(row.amount),
      signedAmount: signedAmount(row.kind, money(row.amount)),
      orderNumber: row.orderNumber || null,
      note: row.note,
      occurredAt: row.occurredAt.toISOString(),
      paidAt: row.paidAt?.toISOString() ?? null,
    })),
  }
}

/** Admin/store settlement: mark pending ledger rows paid (optionally scoped). */
export async function markRiderLedgerPaid(input: {
  riderId: string
  entryIds?: string[]
  throughDate?: Date
}) {
  const where: Prisma.RiderLedgerEntryWhereInput = {
    riderId: input.riderId,
    status: 'pending',
    ...(input.entryIds?.length ? { id: { in: input.entryIds } } : {}),
    ...(input.throughDate ? { occurredAt: { lte: input.throughDate } } : {}),
  }
  const now = new Date()
  const result = await prisma.riderLedgerEntry.updateMany({
    where,
    data: { status: 'paid', paidAt: now },
  })
  return { updated: result.count, paidAt: now.toISOString() }
}
