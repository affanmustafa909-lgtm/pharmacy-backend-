import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import {
  applyReferralCode,
  evaluateVoucher,
  pointsBalance,
  referralCodeFor,
} from '../services/loyalty.js'
import { getOpsConfig } from '../services/opsConfig.js'

const bad = (error: unknown) =>
  error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the values') : error
const round2 = (value: number) => Math.round(value * 100) / 100

/* ============================ ADMIN ============================ */
export const adminLoyaltyRouter = Router()
adminLoyaltyRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

const voucherSchema = z.object({
  code: z.string().trim().min(3, 'Code needs at least 3 characters').max(32).regex(/^[A-Za-z0-9_-]+$/, 'Use letters, numbers, - or _ only'),
  label: z.string().trim().max(120).default(''),
  kind: z.enum(['PERCENT', 'FIXED']),
  value: z.number().positive('Value must be greater than 0'),
  minOrder: z.number().min(0).default(0),
  maxDiscount: z.number().positive().nullable().optional(),
  usageLimit: z.number().int().positive().nullable().optional(),
  perCustomerLimit: z.number().int().min(1).default(1),
  startsAt: z.string().datetime().nullable().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  active: z.boolean().default(true),
})

function mapVoucher(row: {
  id: string; code: string; label: string; kind: string; value: unknown; minOrder: unknown
  maxDiscount: unknown | null; usageLimit: number | null; perCustomerLimit: number
  startsAt: Date | null; expiresAt: Date | null; active: boolean; usedCount: number; createdAt: Date
}) {
  const now = new Date()
  const expired = Boolean(row.expiresAt && row.expiresAt < now)
  const exhausted = row.usageLimit != null && row.usedCount >= row.usageLimit
  return {
    id: row.id,
    code: row.code,
    label: row.label,
    kind: row.kind,
    value: Number(row.value),
    minOrder: Number(row.minOrder),
    maxDiscount: row.maxDiscount == null ? null : Number(row.maxDiscount),
    usageLimit: row.usageLimit,
    perCustomerLimit: row.perCustomerLimit,
    startsAt: row.startsAt?.toISOString() ?? null,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    active: row.active,
    usedCount: row.usedCount,
    state: !row.active ? 'inactive' : expired ? 'expired' : exhausted ? 'used_up' : 'live',
    createdAt: row.createdAt.toISOString(),
  }
}

adminLoyaltyRouter.get('/overview', async (_req, res, next) => {
  try {
    const [vouchers, redemptions, entries, referrals, config] = await Promise.all([
      prisma.voucher.findMany({ orderBy: { createdAt: 'desc' } }),
      prisma.voucherRedemption.findMany({ orderBy: { createdAt: 'desc' }, take: 50, include: { voucher: { select: { code: true } } } }),
      prisma.loyaltyEntry.findMany({ orderBy: { createdAt: 'desc' }, take: 50 }),
      prisma.referral.findMany({ orderBy: { createdAt: 'desc' }, take: 50 }),
      getOpsConfig(),
    ])
    const ids = [...new Set([...entries.map((row) => row.customerId), ...redemptions.map((row) => row.customerId), ...referrals.flatMap((row) => [row.referrerId, row.refereeId])])]
    const users = await prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true } })
    const byId = new Map(users.map((user) => [user.id, user]))
    const nameOf = (id: string) => byId.get(id)?.name || byId.get(id)?.email || 'Customer'

    res.json({
      config,
      vouchers: vouchers.map(mapVoucher),
      redemptions: redemptions.map((row) => ({
        id: row.id,
        code: row.voucher.code,
        customerName: nameOf(row.customerId),
        orderNumber: row.orderNumber,
        amount: Number(row.amount),
        createdAt: row.createdAt.toISOString(),
      })),
      ledger: entries.map((row) => ({
        id: row.id,
        customerId: row.customerId,
        customerName: nameOf(row.customerId),
        points: row.points,
        reason: row.reason,
        orderNumber: row.orderNumber,
        createdAt: row.createdAt.toISOString(),
      })),
      referrals: referrals.map((row) => ({
        id: row.id,
        referrerName: nameOf(row.referrerId),
        refereeName: nameOf(row.refereeId),
        rewarded: row.rewarded,
        createdAt: row.createdAt.toISOString(),
      })),
    })
  } catch (error) {
    next(error)
  }
})

adminLoyaltyRouter.post('/vouchers', async (req, res, next) => {
  try {
    const body = voucherSchema.parse(req.body)
    if (body.kind === 'PERCENT' && body.value > 100) throw new HttpError(400, 'A percentage cannot be more than 100')
    const code = body.code.toUpperCase()
    if (await prisma.voucher.findUnique({ where: { code } })) throw new HttpError(409, 'This voucher code already exists')
    if (await prisma.promoCode.findUnique({ where: { code } })) throw new HttpError(409, 'This code is already used as a promo code')
    const created = await prisma.voucher.create({
      data: {
        code,
        label: body.label,
        kind: body.kind,
        value: body.value,
        minOrder: body.minOrder,
        maxDiscount: body.maxDiscount ?? null,
        usageLimit: body.usageLimit ?? null,
        perCustomerLimit: body.perCustomerLimit,
        startsAt: body.startsAt ? new Date(body.startsAt) : null,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
        active: body.active,
      },
    })
    res.status(201).json({ voucher: mapVoucher(created) })
  } catch (error) {
    next(bad(error))
  }
})

adminLoyaltyRouter.patch('/vouchers/:id', async (req, res, next) => {
  try {
    const body = voucherSchema.omit({ code: true, kind: true }).partial().parse(req.body)
    const updated = await prisma.voucher.update({
      where: { id: String(req.params.id) },
      data: {
        ...(body.label !== undefined ? { label: body.label } : {}),
        ...(body.value !== undefined ? { value: body.value } : {}),
        ...(body.minOrder !== undefined ? { minOrder: body.minOrder } : {}),
        ...(body.maxDiscount !== undefined ? { maxDiscount: body.maxDiscount } : {}),
        ...(body.usageLimit !== undefined ? { usageLimit: body.usageLimit } : {}),
        ...(body.perCustomerLimit !== undefined ? { perCustomerLimit: body.perCustomerLimit } : {}),
        ...(body.startsAt !== undefined ? { startsAt: body.startsAt ? new Date(body.startsAt) : null } : {}),
        ...(body.expiresAt !== undefined ? { expiresAt: body.expiresAt ? new Date(body.expiresAt) : null } : {}),
        ...(body.active !== undefined ? { active: body.active } : {}),
      },
    })
    res.json({ voucher: mapVoucher(updated) })
  } catch (error) {
    next(bad(error))
  }
})

/** Manual points adjustment by an admin (gift or correction). The reason is mandatory. */
adminLoyaltyRouter.post('/adjust', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') throw new HttpError(403, 'Only an admin can adjust points')
    const body = z
      .object({
        email: z.string().trim().email('Enter the customer email'),
        points: z.number().int().refine((value) => value !== 0, 'Points cannot be 0'),
        reason: z.string().trim().min(3, 'Add a short reason').max(120),
      })
      .parse(req.body)
    const customer = await prisma.user.findFirst({
      where: { email: body.email.toLowerCase(), role: 'CUSTOMER' },
    })
    if (!customer) throw new HttpError(404, 'No customer found with this email')
    if (body.points < 0 && (await pointsBalance(customer.id)) + body.points < 0) {
      throw new HttpError(400, 'This would make the balance negative')
    }
    await prisma.loyaltyEntry.create({
      data: { customerId: customer.id, points: body.points, reason: `admin: ${body.reason}` },
    })
    res.json({ balance: await pointsBalance(customer.id) })
  } catch (error) {
    next(bad(error))
  }
})

/* =========================== CUSTOMER =========================== */
export const customerLoyaltyRouter = Router()
customerLoyaltyRouter.use(requireAuth, requireRole('CUSTOMER'))

customerLoyaltyRouter.get('/me', async (req, res, next) => {
  try {
    const customerId = req.user!.id
    const [config, balance, entries, referral, referred] = await Promise.all([
      getOpsConfig(),
      pointsBalance(customerId),
      prisma.loyaltyEntry.findMany({ where: { customerId }, orderBy: { createdAt: 'desc' }, take: 50 }),
      prisma.referral.findUnique({ where: { refereeId: customerId } }),
      prisma.referral.count({ where: { referrerId: customerId } }),
    ])
    res.json({
      enabled: config.loyaltyEnabled,
      balance,
      balanceValue: round2(balance * config.pointValue),
      pointValue: config.pointValue,
      earnRate: config.pointsPerCurrency,
      referralCode: referralCodeFor(customerId),
      referralReward: { forYou: config.referrerRewardPoints, forFriend: config.refereeRewardPoints },
      referredCount: referred,
      referredBy: Boolean(referral),
      ledger: entries.map((row) => ({
        id: row.id,
        points: row.points,
        reason: row.reason,
        orderNumber: row.orderNumber,
        createdAt: row.createdAt.toISOString(),
      })),
    })
  } catch (error) {
    next(error)
  }
})

/** Turns points into a single-use voucher code worth points x point value. */
customerLoyaltyRouter.post('/redeem', async (req, res, next) => {
  try {
    const { points } = z.object({ points: z.number().int().min(10, 'Redeem at least 10 points') }).parse(req.body)
    const customerId = req.user!.id
    const config = await getOpsConfig()
    if (!config.loyaltyEnabled) throw new HttpError(400, 'Loyalty rewards are not available right now')
    if ((await pointsBalance(customerId)) < points) throw new HttpError(400, 'You do not have enough points')

    const code = `PTS-${randomBytes(3).toString('hex').toUpperCase()}`
    const value = round2(points * config.pointValue)
    if (value <= 0) throw new HttpError(400, 'Points cannot be redeemed right now')
    const expiresAt = new Date(Date.now() + 30 * 86_400_000)

    await prisma.$transaction([
      prisma.loyaltyEntry.create({ data: { customerId, points: -points, reason: `redeemed ${code}` } }),
      prisma.voucher.create({
        data: { code, label: 'Redeemed points', kind: 'FIXED', value, usageLimit: 1, perCustomerLimit: 1, expiresAt },
      }),
    ])
    res.status(201).json({ code, value, expiresAt: expiresAt.toISOString(), balance: await pointsBalance(customerId) })
  } catch (error) {
    next(bad(error))
  }
})

customerLoyaltyRouter.post('/referral', async (req, res, next) => {
  try {
    const { code } = z.object({ code: z.string().trim().min(1, 'Enter a referral code') }).parse(req.body)
    await applyReferralCode(req.user!.id, code)
    res.status(201).json({ applied: true })
  } catch (error) {
    next(bad(error))
  }
})

/** Lets the app show the discount before checkout. */
customerLoyaltyRouter.get('/voucher-check', async (req, res, next) => {
  try {
    const q = z.object({ code: z.string().min(1), subtotal: z.coerce.number().min(0) }).parse(req.query)
    const result = await evaluateVoucher({ code: q.code, customerId: req.user!.id, subtotal: q.subtotal })
    if (!result) throw new HttpError(400, 'Voucher is not valid')
    res.json({ code: result.voucher.code, discount: result.discount })
  } catch (error) {
    next(bad(error))
  }
})
