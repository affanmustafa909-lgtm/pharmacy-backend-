import { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { buildCurrencyConfig, normalizeCurrency, normalizeCurrencyCode } from './currency.js'
import { listScopedRiderNotifications } from './notifications.js'
import { money } from './money.js'
import { listRiderCodWallet } from './codCash.js'

export type EarningsRange =
  | 'today'
  | 'yesterday'
  | 'week'
  | 'month'
  | 'lifetime'
  | 'custom'

function startOfLocalDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0)
}

function endOfLocalDay(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999)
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
    const from = fromIso ? new Date(fromIso) : null
    const to = toIso ? new Date(toIso) : null
    if (!from || Number.isNaN(from.getTime()) || !to || Number.isNaN(to.getTime())) {
      throw new Error('Custom range requires valid from and to dates')
    }
    return { from: startOfLocalDay(from), to: endOfLocalDay(to), label: 'Custom' }
  }
  if (range === 'today') {
    return { from: startOfLocalDay(now), to: endOfLocalDay(now), label: 'Today' }
  }
  if (range === 'yesterday') {
    const y = new Date(now)
    y.setDate(y.getDate() - 1)
    return { from: startOfLocalDay(y), to: endOfLocalDay(y), label: 'Yesterday' }
  }
  if (range === 'week') {
    const from = startOfLocalDay(now)
    from.setDate(from.getDate() - 6)
    return { from, to: endOfLocalDay(now), label: 'This week' }
  }
  // month
  const from = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0)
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

export async function buildRiderDashboard(riderId: string, storeId: string) {
  const now = new Date()
  const todayFrom = startOfLocalDay(now)
  const todayTo = endOfLocalDay(now)
  const monthFrom = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0)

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
        storeId,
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
    select: { currency: true },
  })
  const currencyConfig = buildCurrencyConfig(setting?.currency)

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
    payoutRulesConfigured: false,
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
    select: { currency: true },
  })
  const currencyConfig = buildCurrencyConfig(setting?.currency)

  return {
    range: window.label,
    from: window.from?.toISOString() ?? null,
    to: window.to?.toISOString() ?? null,
    currency: normalizeCurrency(currencyConfig.code),
    currencyCode: normalizeCurrencyCode(currencyConfig.code),
    currencyConfig,
    payoutRulesConfigured: false,
    bonusesSupported: false,
    deductionsSupported: false,
    /**
     * Verified from Order.deliveryCharge on delivered trips.
     * This is the customer delivery fee, NOT a confirmed rider payout.
     */
    associatedDeliveryFees,
    bonuses: 0,
    deductions: 0,
    /** No rider commission / salary ledger exists yet. */
    netEarnings: null as number | null,
    pendingPayout: null as number | null,
    paidAmount: null as number | null,
    codCollectedOnTrips,
    codNote: 'COD collected from customers is pharmacy cash — excluded from earnings',
    missingRequirements: [
      'Rider commission / fee-share rule',
      'Rider payout / settlement ledger',
      'Bonus and deduction records',
    ],
    deliveries: orders.map((order) => ({
      orderNumber: order.number,
      deliveredAt: order.deliveredAt?.toISOString() ?? null,
      customerName: order.customer.name,
      deliveryFee: money(order.deliveryCharge),
      orderTotal: money(order.total),
      paymentLabel: order.paymentLabel,
      codCollected: money(order.codCollectedAmount ?? 0),
      /** Payout status unknown until rider pay rules exist */
      paymentStatus: 'not_configured' as const,
    })),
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
            ? { status: { in: ['cancelled'] } }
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
