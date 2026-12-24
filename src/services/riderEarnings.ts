import { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { HttpError } from '../lib/http.js'
import { dec, money } from './money.js'
import { normalizeCurrencyCode } from './currency.js'

export type RiderPayoutConfig = {
  enabled: boolean
  fixedPerDelivery: number
  percentOfDeliveryFee: number
}

export type ResolvedRiderPayoutConfig = RiderPayoutConfig & {
  configured: boolean
}

function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

function finiteNonNegative(value: unknown, max: number) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) return 0
  return roundMoney(value)
}

export function normalizeRiderPayoutConfig(raw: unknown): RiderPayoutConfig {
  const source =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {}
  return {
    enabled: source.enabled === true,
    fixedPerDelivery: finiteNonNegative(source.fixedPerDelivery, 1_000_000),
    percentOfDeliveryFee: finiteNonNegative(source.percentOfDeliveryFee, 100),
  }
}

export function isRiderPayoutConfigured(config: RiderPayoutConfig) {
  return (
    config.enabled &&
    (config.fixedPerDelivery > 0 || config.percentOfDeliveryFee > 0)
  )
}

export function resolveRiderPayoutConfig(raw: unknown): ResolvedRiderPayoutConfig {
  const config = normalizeRiderPayoutConfig(raw)
  return { ...config, configured: isRiderPayoutConfigured(config) }
}

export function validateRiderPayoutConfigInput(input: unknown): RiderPayoutConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new HttpError(400, 'Payout configuration is required', 'INVALID_PAYOUT_CONFIG')
  }
  const source = input as Record<string, unknown>
  if (typeof source.enabled !== 'boolean') {
    throw new HttpError(400, 'enabled must be true or false', 'INVALID_PAYOUT_CONFIG')
  }
  const fixed = source.fixedPerDelivery
  const percent = source.percentOfDeliveryFee
  if (typeof fixed !== 'number' || !Number.isFinite(fixed) || fixed < 0 || fixed > 1_000_000) {
    throw new HttpError(400, 'Fixed per delivery must be between 0 and 1,000,000', 'INVALID_PAYOUT_CONFIG')
  }
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) {
    throw new HttpError(400, 'Percent of delivery fee must be between 0 and 100', 'INVALID_PAYOUT_CONFIG')
  }
  const config: RiderPayoutConfig = {
    enabled: source.enabled,
    fixedPerDelivery: roundMoney(fixed),
    percentOfDeliveryFee: roundMoney(percent),
  }
  if (config.enabled && config.fixedPerDelivery === 0 && config.percentOfDeliveryFee === 0) {
    throw new HttpError(
      400,
      'Enabled payout rules require a positive fixed amount or percentage',
      'INVALID_PAYOUT_CONFIG',
    )
  }
  return config
}

export function calculateDeliveryEarning(
  deliveryCharge: number | Prisma.Decimal | string,
  config: RiderPayoutConfig,
) {
  const fee = new Prisma.Decimal(deliveryCharge)
  if (!fee.isFinite() || fee.lt(0)) return 0
  const amount = new Prisma.Decimal(config.fixedPerDelivery).add(
    fee.mul(config.percentOfDeliveryFee).div(100),
  )
  return amount.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber()
}

export async function getRiderPayoutConfig(): Promise<ResolvedRiderPayoutConfig> {
  const setting = await prisma.setting.findUnique({
    where: { id: 'default' },
    select: { riderPayoutConfig: true },
  })
  return resolveRiderPayoutConfig(setting?.riderPayoutConfig)
}

export async function setRiderPayoutConfig(
  input: unknown,
): Promise<ResolvedRiderPayoutConfig> {
  const config = validateRiderPayoutConfigInput(input)
  await prisma.setting.upsert({
    where: { id: 'default' },
    update: { riderPayoutConfig: config },
    create: { id: 'default', riderPayoutConfig: config },
  })
  return { ...config, configured: isRiderPayoutConfigured(config) }
}

export function deliveryEarningReferenceKey(orderId: string) {
  return `delivery_fee:${orderId}`
}

export async function postRiderDeliveryEarningForOrder(
  orderId: string,
  client: Prisma.TransactionClient = prisma,
) {
  const order = await client.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      status: true,
      deliveryType: true,
      riderId: true,
      storeId: true,
      deliveryCharge: true,
    },
  })
  if (
    !order ||
    order.status !== 'delivered' ||
    !order.riderId ||
    order.deliveryType === 'pickup'
  ) {
    return null
  }

  const referenceKey = deliveryEarningReferenceKey(order.id)
  const existing = await client.riderEarningLedger.findUnique({
    where: { referenceKey },
  })
  if (existing) return existing

  const setting = await client.setting.findUnique({
    where: { id: 'default' },
    select: { riderPayoutConfig: true, currency: true },
  })
  const config = normalizeRiderPayoutConfig(setting?.riderPayoutConfig)
  if (!isRiderPayoutConfigured(config)) return null

  const netAmount = calculateDeliveryEarning(money(order.deliveryCharge), config)
  if (netAmount <= 0) return null

  await client.riderEarningLedger.createMany({
    data: [
      {
        riderId: order.riderId,
        orderId: order.id,
        storeId: order.storeId,
        source: 'delivery_fee',
        status: 'pending',
        currency: normalizeCurrencyCode(setting?.currency),
        grossAmount: dec(netAmount),
        commissionAmount: dec(0),
        bonusAmount: dec(0),
        deductionAmount: dec(0),
        adjustmentAmount: dec(0),
        netAmount: dec(netAmount),
        referenceKey,
        note: `Configured rule: fixed ${config.fixedPerDelivery} + ${config.percentOfDeliveryFee}% of delivery fee`,
      },
    ],
    skipDuplicates: true,
  })
  return client.riderEarningLedger.findUnique({ where: { referenceKey } })
}

export async function getRiderLedgerSummary(
  riderId: string,
  window?: { from: Date | null; to: Date | null },
) {
  const where: Prisma.RiderEarningLedgerWhereInput = { riderId }
  if (window?.from || window?.to) {
    where.createdAt = {
      ...(window.from ? { gte: window.from } : {}),
      ...(window.to ? { lte: window.to } : {}),
    }
  }
  const entries = await prisma.riderEarningLedger.findMany({
    where,
    select: { status: true, netAmount: true },
  })
  const sumStatus = (status: string) =>
    roundMoney(
      entries
        .filter((entry) => entry.status === status)
        .reduce((sum, entry) => sum + Number(entry.netAmount), 0),
    )
  const pending = sumStatus('pending')
  const approved = sumStatus('approved')
  const payable = sumStatus('payable')
  const paid = sumStatus('paid')
  const reversed = sumStatus('reversed')
  const netEarnings = roundMoney(
    entries
      .filter((entry) => entry.status !== 'reversed')
      .reduce((sum, entry) => sum + Number(entry.netAmount), 0),
  )
  return {
    pending,
    approved,
    payable,
    paid,
    reversed,
    netEarnings,
    pendingPayout: roundMoney(pending + approved + payable),
  }
}

export function reconcilePayoutAmount(netAmounts: Array<number | string>, payoutAmount: number) {
  const totalCents = netAmounts.reduce<number>((sum, value) => {
    const decimal = typeof value === 'string' ? value : value.toFixed(2)
    return sum + Math.round(Number(decimal) * 100)
  }, 0)
  const payoutCents = Math.round(payoutAmount * 100)
  return Number.isFinite(payoutCents) && totalCents === payoutCents
}

export async function getRiderLedgerBalance(riderId: string) {
  const [entries, payouts] = await Promise.all([
    prisma.riderEarningLedger.findMany({
      where: { riderId },
      select: { status: true, currency: true, netAmount: true },
    }),
    prisma.riderPayout.findMany({
      where: { riderId, status: { in: ['approved', 'paid'] } },
      select: { status: true, amount: true, currency: true },
    }),
  ])

  const sumStatus = (status: 'pending' | 'approved' | 'payable' | 'paid' | 'reversed') =>
    entries.filter((entry) => entry.status === status).reduce((sum, entry) => sum + Number(entry.netAmount), 0)

  return {
    pending: sumStatus('pending'),
    payable: sumStatus('payable'),
    approved: sumStatus('approved'),
    paid: sumStatus('paid'),
    reversed: sumStatus('reversed'),
    payoutApproved: payouts.filter((payout) => payout.status === 'approved').reduce((sum, payout) => sum + Number(payout.amount), 0),
    payoutPaid: payouts.filter((payout) => payout.status === 'paid').reduce((sum, payout) => sum + Number(payout.amount), 0),
  }
}

export async function listRiderEarnings(riderId: string, page = 1, limit = 20) {
  const safePage = Math.max(1, Math.floor(page))
  const safeLimit = Math.min(50, Math.max(1, Math.floor(limit)))
  const [total, entries, payouts, balance] = await Promise.all([
    prisma.riderEarningLedger.count({ where: { riderId } }),
    prisma.riderEarningLedger.findMany({
      where: { riderId },
      orderBy: { createdAt: 'desc' },
      skip: (safePage - 1) * safeLimit,
      take: safeLimit,
    }),
    prisma.riderPayout.findMany({ where: { riderId }, orderBy: { createdAt: 'desc' }, take: 50 }),
    getRiderLedgerBalance(riderId),
  ])
  return {
    total,
    page: safePage,
    limit: safeLimit,
    balance,
    entries: entries.map((entry) => ({
      id: entry.id,
      orderId: entry.orderId,
      source: entry.source,
      status: entry.status,
      currency: entry.currency,
      grossAmount: Number(entry.grossAmount),
      commissionAmount: Number(entry.commissionAmount),
      bonusAmount: Number(entry.bonusAmount),
      deductionAmount: Number(entry.deductionAmount),
      adjustmentAmount: Number(entry.adjustmentAmount),
      netAmount: Number(entry.netAmount),
      referenceKey: entry.referenceKey,
      note: entry.note,
      payoutId: entry.payoutId,
      createdAt: entry.createdAt.toISOString(),
      approvedAt: entry.approvedAt?.toISOString() ?? null,
      payableAt: entry.payableAt?.toISOString() ?? null,
      paidAt: entry.paidAt?.toISOString() ?? null,
    })),
    payouts: payouts.map((payout) => ({
      id: payout.id,
      status: payout.status,
      currency: payout.currency,
      amount: Number(payout.amount),
      method: payout.method,
      reference: payout.reference,
      note: payout.note,
      approvedAt: payout.approvedAt?.toISOString() ?? null,
      paidAt: payout.paidAt?.toISOString() ?? null,
      reversedAt: payout.reversedAt?.toISOString() ?? null,
      createdAt: payout.createdAt.toISOString(),
    })),
  }
}

export async function approveRiderLedgerEntry(input: {
  entryId: string
  actorId: string
  storeId: string
}) {
  return prisma.$transaction(async (tx) => {
    const entry = await tx.riderEarningLedger.findUnique({ where: { id: input.entryId } })
    if (!entry) throw new HttpError(404, 'Earning entry not found')
    if (entry.storeId !== input.storeId) throw new HttpError(403, 'Cross-store earning action blocked')
    if (entry.status !== 'pending') throw new HttpError(409, 'Earning entry is not pending', 'LEDGER_STATUS_CONFLICT')
    const updated = await tx.riderEarningLedger.updateMany({
      where: { id: entry.id, status: 'pending' },
      data: { status: 'approved', approvedAt: new Date() },
    })
    if (updated.count !== 1) {
      throw new HttpError(409, 'Earning entry is no longer pending', 'LEDGER_STATUS_CONFLICT')
    }
    return tx.riderEarningLedger.findUniqueOrThrow({ where: { id: entry.id } })
  })
}

export async function markRiderLedgerEntryPayable(input: {
  entryId: string
  actorId: string
  storeId: string
}) {
  return prisma.$transaction(async (tx) => {
    const entry = await tx.riderEarningLedger.findUnique({ where: { id: input.entryId } })
    if (!entry) throw new HttpError(404, 'Earning entry not found')
    if (entry.storeId !== input.storeId) throw new HttpError(403, 'Cross-store earning action blocked')
    if (entry.status !== 'approved') {
      throw new HttpError(409, 'Earning entry must be approved before it can be made payable', 'LEDGER_STATUS_CONFLICT')
    }
    const updated = await tx.riderEarningLedger.updateMany({
      where: { id: entry.id, status: 'approved', payoutId: null },
      data: { status: 'payable', payableAt: new Date() },
    })
    if (updated.count !== 1) {
      throw new HttpError(409, 'Earning entry is no longer approved', 'LEDGER_STATUS_CONFLICT')
    }
    return tx.riderEarningLedger.findUniqueOrThrow({ where: { id: entry.id } })
  })
}

export async function createRiderPayout(input: {
  riderId: string
  storeId: string
  actorId: string
  amount: number
  currency: string
  method: string
  reference: string
  note?: string
  entryIds: string[]
}) {
  if (!Number.isFinite(input.amount) || input.amount <= 0) {
    throw new HttpError(400, 'Payout amount must be positive')
  }
  if (input.entryIds.length === 0) throw new HttpError(400, 'Select payable ledger entries')

  return prisma.$transaction(async (tx) => {
    const entries = await tx.riderEarningLedger.findMany({
      where: { id: { in: [...new Set(input.entryIds)] }, riderId: input.riderId, storeId: input.storeId },
    })
    if (entries.length !== new Set(input.entryIds).size) throw new HttpError(400, 'One or more entries are invalid')
    if (entries.some((entry) => entry.status !== 'payable' || entry.payoutId)) {
      throw new HttpError(409, 'Only payable unassigned ledger entries can be paid')
    }

    if (entries.some((entry) => entry.currency !== input.currency)) {
      throw new HttpError(400, 'Payout currency must match the selected ledger entries', 'PAYOUT_CURRENCY_MISMATCH')
    }

    if (!reconcilePayoutAmount(entries.map((entry) => entry.netAmount.toString()), input.amount)) {
      throw new HttpError(400, 'Payout amount must reconcile exactly to selected ledger entries', 'PAYOUT_RECONCILIATION_FAILED')
    }

    let payout
    try {
      payout = await tx.riderPayout.create({
        data: {
          riderId: input.riderId,
          storeId: input.storeId,
          status: 'pending',
          currency: input.currency,
          amount: new Prisma.Decimal(input.amount.toFixed(2)),
          method: input.method.trim(),
          reference: input.reference.trim(),
          note: input.note?.trim() || '',
          approvedById: null,
          approvedAt: null,
        },
      })
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new HttpError(409, 'This payout reference has already been used', 'PAYOUT_REFERENCE_CONFLICT')
      }
      throw error
    }

    const claimed = await tx.riderEarningLedger.updateMany({
      where: { id: { in: entries.map((entry) => entry.id) }, status: 'payable', payoutId: null },
      data: { payoutId: payout.id },
    })
    if (claimed.count !== entries.length) {
      throw new HttpError(409, 'One or more ledger entries were claimed concurrently', 'PAYOUT_ENTRY_CONFLICT')
    }

    return payout
  })
}

export async function approveRiderPayout(input: {
  payoutId: string
  actorId: string
  storeId: string
}) {
  return prisma.$transaction(async (tx) => {
    const payout = await tx.riderPayout.findUnique({ where: { id: input.payoutId } })
    if (!payout) throw new HttpError(404, 'Payout not found')
    if (payout.storeId !== input.storeId) throw new HttpError(403, 'Cross-store payout blocked')
    if (payout.status !== 'pending') throw new HttpError(409, 'Payout is not pending', 'PAYOUT_STATUS_CONFLICT')

    const entryCount = await tx.riderEarningLedger.count({
      where: { payoutId: payout.id, status: 'payable' },
    })
    if (entryCount === 0) throw new HttpError(409, 'Payout has no payable ledger entries')
    const updated = await tx.riderPayout.updateMany({
      where: { id: payout.id, status: 'pending' },
      data: {
        status: 'approved',
        approvedById: input.actorId,
        approvedAt: new Date(),
      },
    })
    if (updated.count !== 1) {
      throw new HttpError(409, 'Payout is no longer pending', 'PAYOUT_STATUS_CONFLICT')
    }
    return tx.riderPayout.findUniqueOrThrow({ where: { id: payout.id } })
  })
}

export async function confirmRiderPayout(input: {
  payoutId: string
  actorId: string
  method: string
  reference: string
  storeId: string
}) {
  if (!input.reference.trim() || !input.method.trim()) {
    throw new HttpError(400, 'Payout method and payment reference are required')
  }
  return prisma.$transaction(async (tx) => {
    const payout = await tx.riderPayout.findUnique({ where: { id: input.payoutId } })
    if (!payout) throw new HttpError(404, 'Payout not found')
    if (payout.storeId !== input.storeId) throw new HttpError(403, 'Cross-store payout blocked')
    if (payout.status === 'paid') throw new HttpError(409, 'Payout already confirmed', 'PAYOUT_ALREADY_PAID')
    if (payout.status !== 'approved') {
      throw new HttpError(409, 'Payout must be approved before payment confirmation', 'PAYOUT_APPROVAL_REQUIRED')
    }

    const entryCount = await tx.riderEarningLedger.count({
      where: { payoutId: payout.id, status: 'payable' },
    })
    if (entryCount === 0) throw new HttpError(409, 'Payout has no payable ledger entries')

    let updated
    try {
      const result = await tx.riderPayout.updateMany({
        where: { id: payout.id, status: 'approved' },
        data: {
          status: 'paid',
          method: input.method.trim(),
          reference: input.reference.trim(),
          paidById: input.actorId,
          paidAt: new Date(),
        },
      })
      if (result.count !== 1) {
        throw new HttpError(409, 'Payout is no longer approved', 'PAYOUT_STATUS_CONFLICT')
      }
      updated = await tx.riderPayout.findUniqueOrThrow({ where: { id: payout.id } })
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new HttpError(409, 'This payout reference has already been used', 'PAYOUT_REFERENCE_CONFLICT')
      }
      throw error
    }
    await tx.riderEarningLedger.updateMany({
      where: { payoutId: payout.id, status: 'payable' },
      data: { status: 'paid', paidAt: new Date() },
    })
    return updated
  })
}
