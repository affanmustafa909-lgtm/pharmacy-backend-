import { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { buildCurrencyConfig, normalizeCurrency, normalizeCurrencyCode } from './currency.js'
import { listScopedRiderNotifications } from './notifications.js'
import { money } from './money.js'
import { listRiderCodWallet } from './codCash.js'
import { getRiderReviewSummary } from './riderReviews.js'
import { getRiderOfferSummary } from './riderOffers.js'
import { pakistanDateKey, pakistanDayEndUtc, pakistanDayStartUtc } from './riderWorkingHours.js'
import {
  getRiderLedgerSummary,
  isRiderPayoutConfigured,
  normalizeRiderPayoutConfig,
} from './riderEarnings.js'

export type EarningsRange =
  | 'today'
  | 'yesterday'
  | 'week'
  | 'month'
  | 'lifetime'
  | 'custom'

function startOfLocalDay(d: Date) {
  return pakistanDayStartUtc(pakistanDateKey(d))
}

function endOfLocalDay(d: Date) {
  return new Date(pakistanDayEndUtc(pakistanDateKey(d)).getTime() - 1)
}

function parseReportingDate(value?: string): Date | null {
  if (!value) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
  if (!match) {
    const date = new Date(value)
    return Number.isNaN(date.getTime()) ? null : date
  }
  const date = pakistanDayStartUtc(value)
  return !Number.isNaN(date.getTime()) && pakistanDateKey(date) === value ? date : null
}

/** Resolve inclusive local-day window for earnings / history filters. */
export function resolveRangeWindow(
  range: EarningsRange,
  fromIso?: string,
  toIso?: string,
): { from: Date | null; to: Date | null; label: string } {
  const now = new Date()
  if (range === 'lifetime') return { from: null, to: null, label: 'Lifetime' }
  if (range === 'custom') {
    const from = parseReportingDate(fromIso)
    const to = parseReportingDate(toIso)
    if (!from || Number.isNaN(from.getTime()) || !to || Number.isNaN(to.getTime()) || from > to) {
      throw new Error('Custom range requires valid from and to dates')
    }
    return { from: startOfLocalDay(from), to: endOfLocalDay(to), label: 'Custom' }
  }
  if (range === 'today') {
    return { from: startOfLocalDay(now), to: endOfLocalDay(now), label: 'Today' }
  }
  if (range === 'yesterday') {
    const y = new Date(now.getTime() - 86_400_000)
    return { from: startOfLocalDay(y), to: endOfLocalDay(y), label: 'Yesterday' }
  }
  if (range === 'week') {
    const from = new Date(startOfLocalDay(now).getTime() - 6 * 86_400_000)
    return { from, to: endOfLocalDay(now), label: 'Last 7 days' }
  }
  // month
  const from = pakistanDayStartUtc(`${pakistanDateKey(now).slice(0, 7)}-01`)
  return { from, to: endOfLocalDay(now), label: 'This month' }
}

function deliveredWhere(riderId: string, from: Date | null, to: Date | null): Prisma.OrderWhereInput {
  return {
    riderId,
    status: 'delivered',
    deliveryType: { not: 'pickup' },
    ...(from || to
      ? {
          deliveredAt: {
            ...(from ? { gte: from } : {}),
            ...(to ? { lte: to } : {}),
          },
        }
      : {}),
  }
}

export async function buildRiderDashboard(riderId: string) {
  const now = new Date()
  const todayFrom = startOfLocalDay(now)
  const todayTo = endOfLocalDay(now)
  const monthFrom = pakistanDayStartUtc(`${pakistanDateKey(now).slice(0, 7)}-01`)

  const [
    rider,
    todayDelivered,
    monthDelivered,
    lifetimeDelivered,
    pendingActive,
    recentDelivered,
    unread,
    wallet,
  ] = await Promise.all([
    prisma.rider.findUniqueOrThrow({
      where: { id: riderId },
      select: { isOnline: true, active: true, approvalStatus: true, name: true },
    }),
    prisma.order.findMany({
      where: deliveredWhere(riderId, todayFrom, todayTo),
      select: { id: true, deliveryCharge: true, total: true, deliveredAt: true, number: true },
    }),
    prisma.order.findMany({
      where: deliveredWhere(riderId, monthFrom, todayTo),
      select: { id: true, deliveryCharge: true },
    }),
    prisma.order.count({ where: deliveredWhere(riderId, null, null) }),
    prisma.order.findMany({
      where: {
        riderId,
        deliveryType: { not: 'pickup' },
        status: { in: ['placed', 'preparing', 'out_for_delivery'] },
      },
      select: {
        number: true,
        status: true,
        addressLine: true,
        customer: { select: { name: true } },
        createdAt: true,
        total: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 8,
    }),
    prisma.order.findMany({
      where: deliveredWhere(riderId, null, null),
      select: {
        number: true,
        status: true,
        deliveredAt: true,
        deliveryCharge: true,
        addressLine: true,
        customer: { select: { name: true } },
      },
      orderBy: { deliveredAt: 'desc' },
      take: 6,
    }),
    listScopedRiderNotifications(riderId, 50),
    listRiderCodWallet(riderId).catch(() => ({
      unsubmittedTotal: 0,
      eligible: [] as unknown[],
      submitted: [] as unknown[],
    })),
  ])

  const sumFee = (rows: { deliveryCharge: Prisma.Decimal | number }[]) =>
    rows.reduce((sum, row) => sum + money(row.deliveryCharge), 0)

  const setting = await prisma.setting.findUnique({
    where: { id: 'default' },
    select: { currency: true, riderPayoutConfig: true },
  })
  const currencyConfig = buildCurrencyConfig(setting?.currency)
  const payoutConfig = normalizeRiderPayoutConfig(setting?.riderPayoutConfig)
  const payoutRulesConfigured = isRiderPayoutConfigured(payoutConfig)

  return {
    online: rider.isOnline,
    active: rider.active,
    approvalStatus: rider.approvalStatus,
    unreadNotifications: unread.unreadCount,
    currency: normalizeCurrency(currencyConfig.code),
    currencyCode: normalizeCurrencyCode(currencyConfig.code),
    currencyConfig,
    today: {
      deliveredCount: todayDelivered.length,
      pendingCount: pendingActive.length,
      /** Customer-facing delivery fees on completed trips — not rider salary. */
      associatedDeliveryFees: Math.round(sumFee(todayDelivered) * 100) / 100,
      orderValueCompleted: Math.round(
        todayDelivered.reduce((sum, row) => sum + money(row.total), 0) * 100,
      ) / 100,
    },
    month: {
      deliveredCount: monthDelivered.length,
      associatedDeliveryFees: Math.round(sumFee(monthDelivered) * 100) / 100,
    },
    lifetime: {
      deliveredCount: lifetimeDelivered,
    },
    cod: {
      heldAmount: money((wallet as { unsubmittedTotal?: number }).unsubmittedTotal ?? 0),
      note: 'COD cash held for pharmacy handover — not rider earnings',
    },
    payoutRulesConfigured,
    payoutRules: payoutRulesConfigured
      ? {
          fixedPerDelivery: payoutConfig.fixedPerDelivery,
          percentOfDeliveryFee: payoutConfig.percentOfDeliveryFee,
        }
      : null,
    activeOrders: pendingActive.map((order) => ({
      number: order.number,
      status: order.status,
      customerName: order.customer.name,
      addressLine: order.addressLine,
      total: money(order.total),
      createdAt: order.createdAt.toISOString(),
    })),
    recentActivity: recentDelivered.map((order) => ({
      number: order.number,
      status: order.status,
      customerName: order.customer.name,
      addressLine: order.addressLine,
      deliveryFee: money(order.deliveryCharge),
      deliveredAt: order.deliveredAt?.toISOString() ?? null,
    })),
  }
}

export async function buildRiderEarnings(
  riderId: string,
  range: EarningsRange,
  fromIso?: string,
  toIso?: string,
) {
  const window = resolveRangeWindow(range, fromIso, toIso)
  const orders = await prisma.order.findMany({
    where: deliveredWhere(riderId, window.from, window.to),
    select: {
      id: true,
      number: true,
      deliveredAt: true,
      deliveryCharge: true,
      total: true,
      paymentLabel: true,
      codCollectedAmount: true,
      addressLine: true,
      customer: { select: { name: true } },
    },
    orderBy: { deliveredAt: 'desc' },
    take: 200,
  })

  const associatedDeliveryFees =
    Math.round(orders.reduce((sum, row) => sum + money(row.deliveryCharge), 0) * 100) / 100
  const codCollectedOnTrips =
    Math.round(
      orders.reduce((sum, row) => sum + money(row.codCollectedAmount ?? 0), 0) * 100,
    ) / 100
  const setting = await prisma.setting.findUnique({
    where: { id: 'default' },
    select: { currency: true, riderPayoutConfig: true },
  })
  const currencyConfig = buildCurrencyConfig(setting?.currency)
  const payoutConfig = normalizeRiderPayoutConfig(setting?.riderPayoutConfig)
  const payoutRulesConfigured = isRiderPayoutConfigured(payoutConfig)
  const [ledgerSummary, ledgerEntries] = payoutRulesConfigured
    ? await Promise.all([
        getRiderLedgerSummary(riderId, window),
        orders.length > 0
          ? prisma.riderEarningLedger.findMany({
              where: {
                riderId,
                source: 'delivery_fee',
                orderId: { in: orders.map((order) => order.id) },
              },
              select: { orderId: true, status: true, netAmount: true },
            })
          : Promise.resolve([]),
      ])
    : [null, []] as const
  const entryByOrder = new Map(
    ledgerEntries
      .filter((entry) => entry.orderId != null)
      .map((entry) => [entry.orderId as string, entry]),
  )

  return {
    range: window.label,
    from: window.from?.toISOString() ?? null,
    to: window.to?.toISOString() ?? null,
    currency: normalizeCurrency(currencyConfig.code),
    currencyCode: normalizeCurrencyCode(currencyConfig.code),
    currencyConfig,
    payoutRulesConfigured,
    payoutRules: payoutRulesConfigured
      ? {
          fixedPerDelivery: payoutConfig.fixedPerDelivery,
          percentOfDeliveryFee: payoutConfig.percentOfDeliveryFee,
        }
      : null,
    bonusesSupported: false,
    deductionsSupported: false,
    /**
     * Verified from Order.deliveryCharge on delivered trips.
     * This is the customer delivery fee, NOT a confirmed rider payout.
     */
    associatedDeliveryFees,
    bonuses: 0,
    deductions: 0,
    netEarnings: ledgerSummary ? ledgerSummary.netEarnings : null,
    pendingPayout: ledgerSummary ? ledgerSummary.pendingPayout : null,
    paidAmount: ledgerSummary ? ledgerSummary.paid : null,
    ledgerBalance: ledgerSummary
      ? {
          pending: ledgerSummary.pending,
          approved: ledgerSummary.approved,
          payable: ledgerSummary.payable,
          paid: ledgerSummary.paid,
          reversed: ledgerSummary.reversed,
        }
      : null,
    codCollectedOnTrips,
    codNote: 'COD collected from customers is pharmacy cash — excluded from earnings',
    missingRequirements: payoutRulesConfigured
      ? []
      : [
          'Rider commission / fee-share rule',
          'Rider payout / settlement ledger',
          'Bonus and deduction records',
        ],
    deliveries: orders.map((order) => {
      const entry = entryByOrder.get(order.id)
      return {
        orderNumber: order.number,
        deliveredAt: order.deliveredAt?.toISOString() ?? null,
        customerName: order.customer.name,
        deliveryFee: money(order.deliveryCharge),
        orderTotal: money(order.total),
        paymentLabel: order.paymentLabel,
        codCollected: money(order.codCollectedAmount ?? 0),
        paymentStatus: payoutRulesConfigured
          ? entry?.status ?? 'not_posted'
          : ('not_configured' as const),
        earningAmount: entry ? Number(entry.netAmount) : null,
      }
    }),
  }
}

export function calculateAverageDeliveryDurationMinutes(durationsMinutes: number[]) {
  const valid = durationsMinutes.filter((value) => Number.isFinite(value) && value >= 0)
  if (valid.length === 0) return null
  return Math.round((valid.reduce((sum, value) => sum + value, 0) / valid.length) * 10) / 10
}

export function calculateFailedDeliveryRate(completedCount: number, failedCount: number) {
  const eligible = completedCount + failedCount
  if (eligible <= 0) return null
  return Math.round((failedCount / eligible) * 1000) / 10
}

export async function buildRiderPerformanceAnalytics(
  riderId: string,
  range: EarningsRange,
  fromIso?: string,
  toIso?: string,
) {
  const window = resolveRangeWindow(range, fromIso, toIso)

  const [deliveredOrders, failedOrders, reviewSummary, offerSummary] = await Promise.all([
    prisma.order.findMany({
      where: {
        riderId,
        status: 'delivered',
        deliveryType: { not: 'pickup' },
        ...(window.from || window.to
          ? {
              deliveredAt: {
                ...(window.from ? { gte: window.from } : {}),
                ...(window.to ? { lte: window.to } : {}),
              },
            }
          : {}),
      },
      select: {
        number: true,
        deliveredAt: true,
        pickupVerifiedAt: true,
        deliveryCharge: true,
      },
    }),
    prisma.order.findMany({
      where: {
        riderId,
        status: 'delivery_failed',
        deliveryType: { not: 'pickup' },
        ...(window.from || window.to
          ? {
              deliveryFailedAt: {
                ...(window.from ? { gte: window.from } : {}),
                ...(window.to ? { lte: window.to } : {}),
              },
            }
          : {}),
      },
      select: { number: true, deliveryFailedAt: true },
    }),
    getRiderReviewSummary(riderId, window),
    getRiderOfferSummary(riderId, window),
  ])

  const durations = deliveredOrders.flatMap((order) => {
    if (!order.pickupVerifiedAt || !order.deliveredAt) return []
    const minutes = (order.deliveredAt.getTime() - order.pickupVerifiedAt.getTime()) / 60000
    return minutes >= 0 && Number.isFinite(minutes) ? [minutes] : []
  })

  const completedCount = deliveredOrders.length
  const failedCount = new Set(failedOrders.map((order) => order.number)).size
  const associatedDeliveryFees = Math.round(
    deliveredOrders.reduce((sum, order) => sum + money(order.deliveryCharge), 0) * 100,
  ) / 100

  const setting = await prisma.setting.findUnique({
    where: { id: 'default' },
    select: { currency: true, riderPayoutConfig: true },
  })
  const currencyConfig = buildCurrencyConfig(setting?.currency)
  const payoutConfig = normalizeRiderPayoutConfig(setting?.riderPayoutConfig)
  const payoutRulesConfigured = isRiderPayoutConfigured(payoutConfig)
  const ledgerSummary = payoutRulesConfigured
    ? await getRiderLedgerSummary(riderId, window)
    : null

  return {
    range: window.label,
    from: window.from?.toISOString() ?? null,
    to: window.to?.toISOString() ?? null,
    currency: normalizeCurrency(currencyConfig.code),
    currencyCode: normalizeCurrencyCode(currencyConfig.code),
    currencyConfig,
    payoutRulesConfigured,
    payoutRules: payoutRulesConfigured
      ? {
          fixedPerDelivery: payoutConfig.fixedPerDelivery,
          percentOfDeliveryFee: payoutConfig.percentOfDeliveryFee,
        }
      : null,
    completedDeliveries: completedCount,
    averageDeliveryTimeMinutes: calculateAverageDeliveryDurationMinutes(durations),
    averageDeliveryTimeLabel:
      durations.length === 0 ? null : `${calculateAverageDeliveryDurationMinutes(durations)} min`,
    validDurationCount: durations.length,
    customerRating: reviewSummary.averageRating,
    customerRatingCount: reviewSummary.reviewCount,
    ratingDistribution: reviewSummary.distribution,
    customerRatingStatus: reviewSummary.reviewCount > 0 ? 'available' as const : 'not_available' as const,
    customerRatingReason: reviewSummary.reviewCount > 0
      ? 'Verified customer reviews linked to delivered orders.'
      : 'No rider ratings have been submitted yet.',
    acceptanceRate: offerSummary.acceptanceRate,
    acceptedCount: offerSummary.acceptedCount,
    eligibleOfferCount: offerSummary.denominator,
    acceptanceStatus: offerSummary.denominator > 0 ? 'available' as const : 'not_available' as const,
    acceptanceReason:
      'Accepted / (accepted + rejected + expired) offers. Cancelled, reassigned, pending, and never-notified offers are excluded.',
    failedDeliveries: failedCount,
    failedDeliveryRate: calculateFailedDeliveryRate(completedCount, failedCount),
    failedDeliveryDenominator: completedCount + failedCount,
    failedDeliveryFormula: 'unique delivery_failed orders / (delivered + unique delivery_failed orders)',
    monthlyEarnings: {
      amount: associatedDeliveryFees,
      status: payoutRulesConfigured
        ? ('configured_ledger_earnings' as const)
        : ('associated_delivery_fees_not_rider_payout' as const),
      netEarnings: ledgerSummary ? ledgerSummary.netEarnings : (null as number | null),
      pendingPayout: ledgerSummary ? ledgerSummary.pendingPayout : (null as number | null),
      paidAmount: ledgerSummary ? ledgerSummary.paid : (null as number | null),
      codCollectedExcluded: true,
      payoutNote: payoutRulesConfigured
        ? `Configured payout rule: fixed ${payoutConfig.fixedPerDelivery} + ${payoutConfig.percentOfDeliveryFee}% of delivery fee. Ledger entries start pending and require admin approval, payout creation, approval, and payment confirmation.`
        : 'Customer delivery fees are associated with completed trips, not verified rider income. Configure rider payout rules in the admin portal to post ledger entries.',
    },
  }
}

export async function buildRiderHistory(
  riderId: string,
  _riderName: string,
  options: { status?: string; from?: string; to?: string },
) {
  const status = (options.status || 'all').toLowerCase()
  const from = options.from ? startOfLocalDay(new Date(options.from)) : null
  const to = options.to ? endOfLocalDay(new Date(options.to)) : null

  const createdRange =
    from || to
      ? {
          createdAt: {
            ...(from ? { gte: from } : {}),
            ...(to ? { lte: to } : {}),
          },
        }
      : {}

  const owned = await prisma.order.findMany({
    where: {
      riderId,
      deliveryType: { not: 'pickup' },
      ...(status === 'delivered'
        ? { status: 'delivered' }
        : status === 'cancelled'
          ? { status: 'cancelled' }
          : status === 'failed'
            ? { status: 'delivery_failed' }
            : status === 'returned'
              ? { status: 'returned_to_pharmacy' }
            : status === 'active'
              ? { status: { in: ['placed', 'preparing', 'out_for_delivery'] } }
              : {}),
      ...createdRange,
    },
    select: {
      number: true,
      status: true,
      createdAt: true,
      deliveredAt: true,
      deliveryCharge: true,
      addressLine: true,
      paymentLabel: true,
      customer: { select: { name: true, phone: true } },
      activities: {
        where: {
          OR: [
            { label: { contains: 'declined' } },
            { label: { contains: 'exception' } },
            { label: { contains: 'cancel' } },
          ],
        },
        orderBy: { createdAt: 'desc' },
        take: 3,
        select: { label: true, detail: true, createdAt: true },
      },
    },
    orderBy: { createdAt: 'desc' },
    take: 100,
  })

  // Declines clear riderId — recover via tagged actor `[rider:<id>] …` (name-only match leaked across riders).
  let declined: typeof owned = []
  if (status === 'all' || status === 'rejected') {
    const declineActs = await prisma.orderActivity.findMany({
      where: {
        label: 'Rider declined assignment',
        actor: { startsWith: `[rider:${riderId}]` },
        ...(from || to
          ? {
              createdAt: {
                ...(from ? { gte: from } : {}),
                ...(to ? { lte: to } : {}),
              },
            }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
      select: {
        detail: true,
        createdAt: true,
        order: {
          select: {
            number: true,
            status: true,
            createdAt: true,
            deliveredAt: true,
            deliveryCharge: true,
            addressLine: true,
            paymentLabel: true,
            customer: { select: { name: true, phone: true } },
          },
        },
      },
    })
    declined = declineActs.map((row) => ({
      number: row.order.number,
      status: 'rejected',
      createdAt: row.createdAt,
      deliveredAt: null,
      deliveryCharge: row.order.deliveryCharge,
      addressLine: row.order.addressLine,
      paymentLabel: row.order.paymentLabel,
      customer: row.order.customer,
      activities: [{ label: 'Rider declined assignment', detail: row.detail, createdAt: row.createdAt }],
    })) as unknown as typeof owned
  }

  const merged = [...owned, ...declined]
  const seen = new Set<string>()
  const items = []
  for (const order of merged) {
    const key = `${order.number}:${order.status}`
    if (seen.has(key)) continue
    seen.add(key)
    const sortAt = order.deliveredAt ?? order.createdAt
    items.push({
      orderNumber: order.number,
      status: order.status,
      createdAt: order.createdAt.toISOString(),
      updatedAt: sortAt.toISOString(),
      deliveredAt: order.deliveredAt?.toISOString() ?? null,
      deliveryFee: money(order.deliveryCharge),
      addressLine: order.addressLine,
      customerName: order.customer.name,
      customerPhone: order.customer.phone,
      paymentLabel: order.paymentLabel,
      reason: order.activities[0]?.detail || order.activities[0]?.label || null,
    })
  }

  items.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
  return { items: items.slice(0, 100) }
}

export function mapRiderProfile(
  rider: {
    id: string
    name: string
    phone: string
    vehicle: string
    vehicleRegistration: string
    address: string
    emergencyContact: string
    emergencyPhone: string
    storeId: string | null
    isPrimary: boolean
    active: boolean
    isOnline: boolean
    onBreak?: boolean
    approvalStatus: string
    idDocumentUrl: string
    licenseDocumentUrl: string
    vehicleDocumentUrl: string
    rejectedReason: string
    reviewedAt: Date | null
    createdAt: Date
    store: { name: string; address: string; phone?: string | null } | null
    user: {
      email: string
      profilePhoto: string | null
      createdAt: Date
      phone: string
    } | null
  },
) {
  const docs = {
    id: Boolean(rider.idDocumentUrl),
    license: Boolean(rider.licenseDocumentUrl),
    vehicle: Boolean(rider.vehicleDocumentUrl),
  }
  return {
    id: rider.id,
    name: rider.name,
    phone: rider.phone,
    email: rider.user?.email ?? '',
    profilePhoto: rider.user?.profilePhoto ?? null,
    address: rider.address,
    vehicle: rider.vehicle,
    vehicleRegistration: rider.vehicleRegistration,
    emergencyContact: rider.emergencyContact,
    emergencyPhone: rider.emergencyPhone,
    storeId: rider.storeId,
    storeName: rider.store?.name ?? '',
    storeAddress: rider.store?.address ?? '',
    storePhone: rider.store?.phone ?? '',
    isPrimary: rider.isPrimary,
    active: rider.active,
    isOnline: rider.isOnline,
    onBreak: Boolean(rider.onBreak),
    approvalStatus: rider.approvalStatus,
    rejectedReason: rider.rejectedReason,
    reviewedAt: rider.reviewedAt?.toISOString() ?? null,
    joinedAt: (rider.user?.createdAt ?? rider.createdAt).toISOString(),
    documents: {
      ...docs,
      status:
        rider.approvalStatus === 'approved'
          ? 'approved'
          : rider.approvalStatus === 'rejected'
            ? 'rejected'
            : docs.id && docs.license
              ? 'pending_review'
              : 'incomplete',
    },
  }
}
