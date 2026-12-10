import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { notifyCustomer } from './notifications.js'
import { getOpsConfig } from './opsConfig.js'

const round2 = (value: number) => Math.round(value * 100) / 100

/** Stable referral code derived from the customer id, e.g. HERA-3K9F2A. */
export function referralCodeFor(userId: string) {
  return `HERA-${userId.slice(-6).toUpperCase()}`
}

export async function pointsBalance(customerId: string) {
  const sum = await prisma.loyaltyEntry.aggregate({
    where: { customerId },
    _sum: { points: true },
  })
  return sum._sum.points ?? 0
}

/** Checks every voucher rule and returns the discount for the given product subtotal. */
export async function evaluateVoucher(input: {
  code: string
  customerId?: string
  subtotal: number
}) {
  const code = input.code.trim().toUpperCase()
  const voucher = await prisma.voucher.findUnique({ where: { code } })
  if (!voucher || !voucher.active) return null

  const now = new Date()
  if (voucher.startsAt && voucher.startsAt > now) {
    throw new HttpError(400, 'This voucher is not active yet', 'VOUCHER_NOT_STARTED')
  }
  if (voucher.expiresAt && voucher.expiresAt < now) {
    throw new HttpError(400, 'This voucher has expired', 'VOUCHER_EXPIRED')
  }
  if (voucher.usageLimit != null && voucher.usedCount >= voucher.usageLimit) {
    throw new HttpError(400, 'This voucher has reached its usage limit', 'VOUCHER_LIMIT')
  }
  if (input.subtotal < Number(voucher.minOrder)) {
    throw new HttpError(
      400,
      `This voucher needs a minimum order of $${Number(voucher.minOrder).toFixed(2)}`,
      'VOUCHER_MIN_ORDER',
    )
  }
  if (input.customerId) {
    const used = await prisma.voucherRedemption.count({
      where: { voucherId: voucher.id, customerId: input.customerId },
    })
    if (used >= voucher.perCustomerLimit) {
      throw new HttpError(400, 'You have already used this voucher', 'VOUCHER_ALREADY_USED')
    }
  }

  let discount =
    voucher.kind === 'PERCENT'
      ? (input.subtotal * Number(voucher.value)) / 100
      : Number(voucher.value)
  if (voucher.maxDiscount != null) discount = Math.min(discount, Number(voucher.maxDiscount))
  discount = round2(Math.min(discount, input.subtotal))
  return { voucher, discount }
}

export async function recordVoucherRedemption(input: {
  voucherId: string
  customerId: string
  orderNumber: string
  amount: number
}) {
  await prisma.$transaction([
    prisma.voucherRedemption.create({
      data: {
        voucherId: input.voucherId,
        customerId: input.customerId,
        orderNumber: input.orderNumber,
        amount: input.amount,
      },
    }),
    prisma.voucher.update({
      where: { id: input.voucherId },
      data: { usedCount: { increment: 1 } },
    }),
  ])
}

/** Awards points for a delivered order and pays the referral reward on the first delivery. */
export async function awardDeliveryRewards(orderNumber: string) {
  const config = await getOpsConfig()
  if (!config.loyaltyEnabled) return
  const order = await prisma.order.findUnique({ where: { number: orderNumber } })
  if (!order || order.status !== 'delivered') return

  const already = await prisma.loyaltyEntry.findFirst({
    where: { orderNumber, reason: 'order' },
  })
  if (!already) {
    const base = Number(order.productSubtotal) - Number(order.discount)
    const points = Math.floor(Math.max(0, base) * config.pointsPerCurrency)
    if (points > 0) {
      await prisma.loyaltyEntry.create({
        data: { customerId: order.customerId, points, reason: 'order', orderNumber },
      })
      await notifyCustomer({
        customerId: order.customerId,
        type: 'loyalty',
        title: 'Points earned',
        body: `You earned ${points} points for order ${orderNumber}.`,
        data: { orderNumber, points },
      }).catch(() => undefined)
    }
  }

  const referral = await prisma.referral.findUnique({ where: { refereeId: order.customerId } })
  if (referral && !referral.rewarded) {
    await prisma.$transaction([
      prisma.referral.update({ where: { id: referral.id }, data: { rewarded: true } }),
      prisma.loyaltyEntry.create({
        data: {
          customerId: referral.referrerId,
          points: config.referrerRewardPoints,
          reason: 'referral_referrer',
          orderNumber,
        },
      }),
      prisma.loyaltyEntry.create({
        data: {
          customerId: order.customerId,
          points: config.refereeRewardPoints,
          reason: 'referral_welcome',
          orderNumber,
        },
      }),
    ])
  }
}

/** Links a new customer to the customer who referred them. One referral per customer. */
export async function applyReferralCode(customerId: string, rawCode: string) {
  const code = rawCode.trim().toUpperCase()
  const match = /^HERA-([A-Z0-9]{6})$/.exec(code)
  if (!match) throw new HttpError(400, 'Referral code is not valid')
  const suffix = match[1].toLowerCase()

  const candidates = await prisma.user.findMany({
    where: { role: 'CUSTOMER', id: { endsWith: suffix } },
    select: { id: true },
    take: 2,
  })
  if (candidates.length !== 1) throw new HttpError(400, 'Referral code is not valid')
  const referrerId = candidates[0].id
  if (referrerId === customerId) throw new HttpError(400, 'You cannot use your own referral code')

  const existing = await prisma.referral.findUnique({ where: { refereeId: customerId } })
  if (existing) throw new HttpError(400, 'A referral code was already applied to your account')

  const delivered = await prisma.order.count({ where: { customerId, status: 'delivered' } })
  if (delivered > 0) throw new HttpError(400, 'Referral codes can only be used before your first delivery')

  return prisma.referral.create({ data: { referrerId, refereeId: customerId } })
}
