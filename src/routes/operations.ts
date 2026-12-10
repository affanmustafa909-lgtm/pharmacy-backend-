import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { daysLeft, isExpired } from '../lib/expiry.js'
import { prisma } from '../lib/prisma.js'
import type { AuthUser } from '../lib/auth.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { rankRidersForStore } from '../services/dispatch.js'
import { getOpsConfig } from '../services/opsConfig.js'
import { accessibleStoreIds, assertStoreAccess } from '../services/permissions.js'

export const operationsRouter = Router()
operationsRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

const DAY_MS = 86_400_000
const ACTIVE_ORDER_STATUSES = ['placed', 'preparing', 'ready_for_pickup', 'collected', 'out_for_delivery'] as const

/** Resolves the stores the caller may see: one requested store, or every store they can access. */
async function resolveStoreIds(req: { user?: AuthUser; query: Record<string, unknown> }) {
  const requested = typeof req.query.storeId === 'string' ? req.query.storeId : ''
  if (requested && requested !== 'all') {
    await assertStoreAccess(req.user!, requested)
    return [requested]
  }
  const allowed = await accessibleStoreIds(req.user!)
  if (allowed) return allowed
  const stores = await prisma.store.findMany({
    where: { status: { not: 'archived' } },
    select: { id: true },
  })
  return stores.map((store) => store.id)
}

/** One call that powers the operational dashboard, stock alerts and purchase suggestions. */
operationsRouter.get('/summary', async (req, res, next) => {
  try {
    const storeIds = await resolveStoreIds(req)
    const now = new Date()
    const weekAgo = new Date(now.getTime() - 7 * DAY_MS)
    const monthAgo = new Date(now.getTime() - 30 * DAY_MS)
    const today = new Date(now.getTime() + 5 * 3_600_000).toISOString().slice(0, 10)

    const [stores, products, batches, prescriptions, orders, riders, earnings, vouchers, redemptions, points] =
      await Promise.all([
        prisma.store.findMany({ where: { id: { in: storeIds } }, select: { id: true, name: true, lowStockThreshold: true } }),
        prisma.product.findMany({ where: { storeId: { in: storeIds }, published: true } }),
        prisma.inventoryBatch.findMany({
          where: { storeId: { in: storeIds }, quantity: { gt: 0 } },
          include: { product: { select: { name: true, sku: true } }, store: { select: { name: true } } },
        }),
        prisma.prescription.findMany({
          where: { storeId: { in: storeIds }, status: { in: ['pending', 'needs_clearer_photo'] } },
          include: { store: { select: { name: true } } },
          orderBy: { submittedAt: 'asc' },
        }),
        prisma.order.findMany({
          where: { storeId: { in: storeIds }, status: { in: [...ACTIVE_ORDER_STATUSES] } },
          include: { store: { select: { name: true } }, rider: { select: { name: true } } },
          orderBy: { createdAt: 'asc' },
        }),
        prisma.rider.findMany({ where: { storeId: { in: storeIds } }, select: { id: true, approvalStatus: true, active: true } }),
        prisma.riderEarning.findMany({ where: { storeId: { in: storeIds } } }),
        prisma.voucher.findMany({ select: { id: true, active: true, expiresAt: true } }),
        prisma.voucherRedemption.findMany({ where: { createdAt: { gte: weekAgo } } }),
        prisma.loyaltyEntry.findMany({ where: { createdAt: { gte: weekAgo }, points: { gt: 0 } } }),
      ])

    const storeName = new Map(stores.map((store) => [store.id, store.name]))
    const storeThreshold = new Map(stores.map((store) => [store.id, store.lowStockThreshold]))

    // ---- Stock: low stock, out of stock, purchase suggestions ----
    const sold = await prisma.orderItem.groupBy({
      by: ['productId'],
      where: {
        productId: { in: products.map((product) => product.id) },
        order: { createdAt: { gte: monthAgo }, status: { not: 'cancelled' } },
      },
      _sum: { quantity: true },
    })
    const soldByProduct = new Map(sold.map((row) => [row.productId, row._sum.quantity ?? 0]))

    const stockRows = products
      .filter((product) => product.lowStockAlerts)
      .map((product) => {
        const threshold = product.lowStockThreshold ?? storeThreshold.get(product.storeId) ?? 12
        const sold30 = soldByProduct.get(product.id) ?? 0
        // Target covers the last 30 days of sales, and never less than twice the alert level
        const target = Math.max(threshold * 2, sold30)
        return {
          productId: product.id,
          name: product.name,
          sku: product.sku,
          storeId: product.storeId,
          storeName: storeName.get(product.storeId) ?? '',
          stock: product.stock,
          threshold,
          sold30,
          suggestedQty: Math.max(0, target - product.stock),
        }
      })
    const lowRows = stockRows.filter((row) => row.stock <= row.threshold).sort((a, b) => a.stock - b.stock)

    // ---- Expiry buckets (batch level) ----
    const expiryRows = batches
      .map((batch) => {
        const left = daysLeft(batch.expiry, now)
        const expired = isExpired(batch.expiry, now)
        return {
          batchId: batch.id,
          productId: batch.productId,
          name: batch.product.name,
          sku: batch.product.sku,
          storeName: batch.store.name,
          batchNumber: batch.batchNumber,
          quantity: batch.quantity,
          expiry: batch.expiry,
          daysLeft: left,
          state: expired ? 'expired' : left != null && left <= 31 ? 'd30' : left != null && left <= 61 ? 'd60' : left != null && left <= 91 ? 'd90' : 'ok',
        }
      })
      .filter((row) => row.state !== 'ok')
      .sort((a, b) => (a.daysLeft ?? 0) - (b.daysLeft ?? 0))
    const countState = (state: string) => expiryRows.filter((row) => row.state === state).length

    // ---- Dispatch ----
    const delivery = orders.filter((order) => order.deliveryType !== 'pickup')
    const awaiting = delivery.filter((order) => !order.riderId && ['placed', 'preparing'].includes(order.status))

    // ---- Payouts ----
    const sumCommission = (rows: typeof earnings) =>
      Math.round(rows.reduce((total, row) => total + Number(row.commission), 0) * 100) / 100
    const pendingEarnings = earnings.filter((row) => row.status === 'pending')

    res.json({
      asOf: now.toISOString(),
      prescriptions: {
        pending: prescriptions.filter((row) => row.status === 'pending').length,
        needsPhoto: prescriptions.filter((row) => row.status === 'needs_clearer_photo').length,
        items: prescriptions.slice(0, 6).map((row) => ({
          number: row.number,
          customerName: row.customerName,
          storeName: row.store.name,
          status: row.status,
          submittedAt: row.submittedAt.toISOString(),
        })),
      },
      dispatch: {
        awaitingAssignment: awaiting.length,
        assigned: delivery.filter((order) => order.riderId && ['placed', 'preparing', 'ready_for_pickup'].includes(order.status)).length,
        inTransit: delivery.filter((order) => ['collected', 'out_for_delivery'].includes(order.status)).length,
        approvedRiders: riders.filter((rider) => rider.approvalStatus === 'approved' && rider.active).length,
        pendingRiders: riders.filter((rider) => rider.approvalStatus === 'pending').length,
        items: awaiting.slice(0, 6).map((order) => ({
          number: order.number,
          storeName: order.store.name,
          createdAt: order.createdAt.toISOString(),
        })),
      },
      payouts: {
        pendingCount: pendingEarnings.length,
        pendingAmount: sumCommission(pendingEarnings),
        approvedToday: sumCommission(earnings.filter((row) => row.status === 'approved' && row.decidedAt && row.settleDate === today)),
      },
      stock: {
        lowCount: lowRows.length,
        outOfStock: stockRows.filter((row) => row.stock <= 0).length,
        items: lowRows.slice(0, 20),
      },
      expiry: {
        expired: countState('expired'),
        within30: countState('d30'),
        within60: countState('d60'),
        within90: countState('d90'),
        items: expiryRows.slice(0, 30),
      },
      purchaseSuggestions: stockRows
        .filter((row) => row.suggestedQty > 0 && row.stock <= row.threshold)
        .sort((a, b) => b.suggestedQty - a.suggestedQty)
        .slice(0, 20),
      promotions: {
        activeVouchers: vouchers.filter((row) => row.active && (!row.expiresAt || row.expiresAt > now)).length,
        redemptions7d: redemptions.length,
        discount7d: Math.round(redemptions.reduce((total, row) => total + Number(row.amount), 0) * 100) / 100,
        pointsIssued7d: points.reduce((total, row) => total + row.points, 0),
      },
    })
  } catch (error) {
    next(error)
  }
})

const configSchema = z.object({
  dispatchEnabled: z.boolean(),
  dispatchMaxActiveOrders: z.number().int().min(1).max(50),
  dispatchMaxDistanceKm: z.number().min(1).max(200),
  dispatchAvgSpeedKmh: z.number().min(5).max(120),
  dispatchLoadMinutes: z.number().min(0).max(120),
  riderSharePercent: z.number().min(0).max(100),
  riderFlatBonus: z.number().min(0).max(1000),
  bfpEnabled: z.boolean(),
  loyaltyEnabled: z.boolean(),
  pointsPerCurrency: z.number().min(0).max(1000),
  pointValue: z.number().min(0).max(100),
  referrerRewardPoints: z.number().int().min(0).max(100000),
  refereeRewardPoints: z.number().int().min(0).max(100000),
})

operationsRouter.get('/config', async (_req, res, next) => {
  try {
    res.json({ config: await getOpsConfig() })
  } catch (error) {
    next(error)
  }
})

operationsRouter.put('/config', async (req, res, next) => {
  try {
    if (req.user!.role !== 'ADMIN') throw new HttpError(403, 'Only an admin can change operational rules')
    const data = configSchema.partial().parse(req.body)
    await getOpsConfig()
    const config = await prisma.opsConfig.update({ where: { id: 'default' }, data })
    res.json({ config })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the values') : error)
  }
})

/** Shows how riders of a store are ranked right now (distance, load, ETA). */
operationsRouter.get('/dispatch-preview', async (req, res, next) => {
  try {
    const storeId = z.string().min(1, 'storeId is required').parse(req.query.storeId)
    await assertStoreAccess(req.user!, storeId)
    res.json({ riders: await rankRidersForStore(storeId) })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the values') : error)
  }
})
