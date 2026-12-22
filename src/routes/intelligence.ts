import { Router } from 'express'
import { z } from 'zod'
import type { AuthUser } from '../lib/auth.js'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { money } from '../services/money.js'
import { resolveAuthorizedStores } from '../services/permissions.js'

export const intelligenceRouter = Router()
intelligenceRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

function zodError(err: unknown) {
  return err instanceof z.ZodError ? new HttpError(400, err.issues[0]?.message || 'Invalid query') : err
}

async function resolveStoreFilter(user: AuthUser, rawStoreId?: string) {
  const allowed = await resolveAuthorizedStores(user, rawStoreId)
  if (allowed === null) {
    return { storeFilter: {}, storeWhere: {} }
  }
  if (allowed.length === 1) {
    return { storeFilter: { storeId: allowed[0] }, storeWhere: { id: allowed[0] } }
  }
  return { storeFilter: { storeId: { in: allowed } }, storeWhere: { id: { in: allowed } } }
}

function parseExpiryDaysLeft(expiry: string): number | null {
  const clean = expiry.trim()
  if (!clean) return null
  let target: Date | null = null
  const mmYy = /^(\d{2})\/(\d{2})$/.exec(clean)
  if (mmYy) {
    const month = Number(mmYy[1])
    const year = 2000 + Number(mmYy[2])
    if (month >= 1 && month <= 12) {
      target = new Date(year, month, 0, 23, 59, 59, 999)
    }
  } else {
    const parsed = new Date(clean)
    if (!Number.isNaN(parsed.getTime())) target = parsed
  }
  if (!target) return null
  const now = new Date()
  return Math.ceil((target.getTime() - now.getTime()) / (24 * 60 * 60 * 1000))
}

/* ==================== 1. SMART EXPIRY & STOCK FORECASTING ==================== */
intelligenceRouter.get('/inventory-forecast', async (req, res, next) => {
  try {
    const q = z
      .object({
        storeId: z.string().optional(),
        windowDays: z.coerce.number().int().min(7).max(180).default(30),
        leadDays: z.coerce.number().int().min(1).max(60).default(7),
      })
      .parse(req.query)

    const { storeFilter, storeWhere } = await resolveStoreFilter(req.user!, q.storeId)
    const since = new Date(Date.now() - q.windowDays * 24 * 60 * 60 * 1000)
    const safetyDays = 7

    const [stores, products, batches, orderItems] = await Promise.all([
      prisma.store.findMany({
        where: storeWhere,
        select: { id: true, code: true, name: true },
        orderBy: { code: 'asc' },
      }),
      prisma.product.findMany({
        where: storeFilter,
        select: {
          id: true,
          storeId: true,
          name: true,
          sku: true,
          stock: true,
          price: true,
          expiry: true,
          batch: true,
          store: { select: { code: true, name: true } },
        },
      }),
      prisma.inventoryBatch.findMany({
        where: { ...storeFilter, quantity: { gt: 0 } },
        select: {
          id: true,
          productId: true,
          storeId: true,
          batchNumber: true,
          quantity: true,
          expiry: true,
          unitCost: true,
          product: { select: { name: true, sku: true, price: true } },
          store: { select: { code: true, name: true } },
        },
      }),
      prisma.orderItem.findMany({
        where: {
          order: {
            ...storeFilter,
            status: { not: 'cancelled' },
            createdAt: { gte: since },
          },
        },
        select: { productId: true, quantity: true },
      }),
    ])

    const soldByProduct = new Map<string, number>()
    for (const item of orderItems) {
      if (!item.productId) continue
      soldByProduct.set(item.productId, (soldByProduct.get(item.productId) ?? 0) + item.quantity)
    }

    let expiredBatches = 0
    let expiring30d = 0
    let expiring60d = 0
    let expiring90d = 0
    let expiredCostValue = 0
    let nearExpiryCostValue = 0
    let costRecordsFound = 0

    const batchRows = batches.map((b) => {
      const daysLeft = parseExpiryDaysLeft(b.expiry)
      let bucket: 'expired' | '0-30d' | '31-60d' | '61-90d' | 'healthy' = 'healthy'
      if (daysLeft !== null) {
        if (daysLeft <= 0) bucket = 'expired'
        else if (daysLeft <= 30) bucket = '0-30d'
        else if (daysLeft <= 60) bucket = '31-60d'
        else if (daysLeft <= 90) bucket = '61-90d'
      }
      const unitCost = b.unitCost !== null ? money(b.unitCost) : null
      if (unitCost !== null && unitCost > 0) costRecordsFound += 1
      const costVal = unitCost !== null ? Number((unitCost * b.quantity).toFixed(2)) : null
      const retailVal = Number((money(b.product.price) * b.quantity).toFixed(2))

      if (bucket === 'expired') {
        expiredBatches += 1
        if (costVal !== null) expiredCostValue += costVal
      } else if (bucket === '0-30d' || bucket === '31-60d' || bucket === '61-90d') {
        if (bucket === '0-30d') expiring30d += 1
        if (bucket === '31-60d') expiring60d += 1
        if (bucket === '61-90d') expiring90d += 1
        if (costVal !== null) nearExpiryCostValue += costVal
      }

      return {
        batchId: b.id,
        productId: b.productId,
        storeId: b.storeId,
        storeCode: b.store.code,
        storeName: b.store.name,
        name: b.product.name,
        sku: b.product.sku,
        batchNumber: b.batchNumber,
        expiry: b.expiry,
        daysLeft,
        expiryBucket: bucket,
        qtyOnHand: b.quantity,
        unitCost,
        costValue: costVal,
        retailValue: retailVal,
      }
    })

    const reorderRecommendations = products
      .map((p) => {
        const unitsSoldWindow = soldByProduct.get(p.id) ?? 0
        const dailyVelocity = Number((unitsSoldWindow / q.windowDays).toFixed(2))
        const targetCoverDays = q.leadDays + safetyDays
        const targetStock = Math.ceil(dailyVelocity * targetCoverDays)
        const suggestedOrderQty = Math.max(0, targetStock - p.stock)
        const daysOfCover =
          dailyVelocity > 0 ? Number((p.stock / dailyVelocity).toFixed(1)) : null
        let stockoutRisk: 'critical' | 'high' | 'medium' | 'low' = 'low'
        if (p.stock <= 0) stockoutRisk = 'critical'
        else if (daysOfCover !== null && daysOfCover <= q.leadDays) stockoutRisk = 'high'
        else if (p.stock <= 10 || (daysOfCover !== null && daysOfCover <= targetCoverDays)) {
          stockoutRisk = 'medium'
        }

        return {
          productId: p.id,
          storeId: p.storeId,
          storeCode: p.store.code,
          storeName: p.store.name,
          name: p.name,
          sku: p.sku,
          stockOnHand: p.stock,
          unitsSoldWindow,
          dailyVelocity,
          daysOfCover,
          suggestedOrderQty,
          stockoutRisk,
          calculationNote:
            dailyVelocity > 0
              ? `Avg ${dailyVelocity}/day × (${q.leadDays}d lead + ${safetyDays}d buffer) − ${p.stock} on hand`
              : p.stock <= 10
                ? `Low stock threshold check (${p.stock} on hand, 0 sales in ${q.windowDays}d)`
                : `No sales recorded in last ${q.windowDays}d`,
        }
      })
      .sort((a, b) => b.suggestedOrderQty - a.suggestedOrderQty || a.stockOnHand - b.stockOnHand)

    const slowAndDeadStock = products
      .filter((p) => p.stock > 0 && (soldByProduct.get(p.id) ?? 0) <= 2)
      .map((p) => {
        const sold = soldByProduct.get(p.id) ?? 0
        return {
          productId: p.id,
          storeCode: p.store.code,
          storeName: p.store.name,
          name: p.name,
          sku: p.sku,
          stockOnHand: p.stock,
          unitsSoldWindow: sold,
          classification: sold === 0 ? ('dead_stock' as const) : ('slow_moving' as const),
          retailTieUp: Number((money(p.price) * p.stock).toFixed(2)),
        }
      })
      .sort((a, b) => b.retailTieUp - a.retailTieUp)

    const branchRisk = stores.map((s) => {
      const storeProds = products.filter((p) => p.storeId === s.id)
      const storeBatches = batchRows.filter((b) => b.storeId === s.id)
      return {
        storeId: s.id,
        storeCode: s.code,
        storeName: s.name,
        skus: storeProds.length,
        outOfStock: storeProds.filter((p) => p.stock <= 0).length,
        lowStock: storeProds.filter((p) => p.stock > 0 && p.stock <= 10).length,
        expiredBatches: storeBatches.filter((b) => b.expiryBucket === 'expired').length,
        nearExpiryBatches: storeBatches.filter((b) =>
          ['0-30d', '31-60d', '61-90d'].includes(b.expiryBucket),
        ).length,
      }
    })

    res.json({
      windowDays: q.windowDays,
      leadDays: q.leadDays,
      summary: {
        totalSkus: products.length,
        totalBatches: batches.length,
        expiredBatches,
        expiring30d,
        expiring60d,
        expiring90d,
        expiredCostValue: Number(expiredCostValue.toFixed(2)),
        nearExpiryCostValue: Number(nearExpiryCostValue.toFixed(2)),
        costDataAvailable: costRecordsFound > 0,
        slowMovingCount: slowAndDeadStock.filter((i) => i.classification === 'slow_moving').length,
        deadStockCount: slowAndDeadStock.filter((i) => i.classification === 'dead_stock').length,
        stockoutRiskCount: reorderRecommendations.filter((r) => r.stockoutRisk === 'critical' || r.stockoutRisk === 'high').length,
      },
      batches: batchRows.sort((a, b) => (a.daysLeft ?? 9999) - (b.daysLeft ?? 9999)).slice(0, 100),
      reorderRecommendations: reorderRecommendations.slice(0, 100),
      slowAndDeadStock: slowAndDeadStock.slice(0, 100),
      branchRisk,
    })
  } catch (err) {
    next(zodError(err))
  }
})

/* ==================== 2. SUPPLIER INTELLIGENCE ==================== */
intelligenceRouter.get('/suppliers', async (req, res, next) => {
  try {
    const q = z.object({ storeId: z.string().optional() }).parse(req.query)
    const { storeFilter, storeWhere } = await resolveStoreFilter(req.user!, q.storeId)

    const [stores, suppliers, invoices] = await Promise.all([
      prisma.store.findMany({
        where: storeWhere,
        select: { id: true, code: true, name: true },
      }),
      prisma.supplier.findMany({
        where: storeFilter,
        select: {
          id: true,
          name: true,
          contact: true,
          address: true,
          active: true,
          storeId: true,
        },
        orderBy: { name: 'asc' },
      }),
      prisma.purchaseInvoice.findMany({
        where: storeFilter,
        include: {
          supplier: { select: { name: true } },
          lines: true,
          payments: { select: { amount: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ])
    const storeMap = new Map(stores.map((s) => [s.id, s]))

    const prodIds = [...new Set(invoices.flatMap((inv) => inv.lines.map((l) => l.productId)))]
    const prodMap = new Map<string, { name: string; sku: string }>()
    if (prodIds.length > 0) {
      const prods = await prisma.product.findMany({
        where: { id: { in: prodIds } },
        select: { id: true, name: true, sku: true },
      })
      prods.forEach((p) => prodMap.set(p.id, { name: p.name, sku: p.sku }))
    }

    let totalSpend = 0
    let totalPaid = 0
    let receivedInvoices = 0
    let draftInvoices = 0

    const bySupplier = new Map<
      string,
      {
        invoiceCount: number
        receivedCount: number
        draftCount: number
        spend: number
        paid: number
        leadDaysSum: number
        leadDaysCount: number
        lastInvoiceAt: string | null
      }
    >()

    const priceHistory: Array<{
      sku: string
      productName: string
      supplierName: string
      invoiceNumber: string
      unitCost: number
      quantity: number
      createdAt: string
    }> = []

    for (const inv of invoices) {
      const linesTotal = inv.lines.reduce((s, l) => s + money(l.unitCost) * l.quantity, 0)
      const invTotal = linesTotal + (inv.taxAmount ? money(inv.taxAmount) : 0)
      const invPaid = inv.payments.reduce((s, p) => s + money(p.amount), 0)
      totalSpend += invTotal
      totalPaid += invPaid
      if (inv.status === 'received') receivedInvoices += 1
      else draftInvoices += 1

      const cur = bySupplier.get(inv.supplierId) ?? {
        invoiceCount: 0,
        receivedCount: 0,
        draftCount: 0,
        spend: 0,
        paid: 0,
        leadDaysSum: 0,
        leadDaysCount: 0,
        lastInvoiceAt: null,
      }
      cur.invoiceCount += 1
      if (inv.status === 'received') cur.receivedCount += 1
      else cur.draftCount += 1
      cur.spend += invTotal
      cur.paid += invPaid
      if (!cur.lastInvoiceAt) cur.lastInvoiceAt = inv.createdAt.toISOString()
      if (inv.receivedAt) {
        const d = Math.max(0, (inv.receivedAt.getTime() - inv.createdAt.getTime()) / (24 * 60 * 60 * 1000))
        cur.leadDaysSum += d
        cur.leadDaysCount += 1
      }
      bySupplier.set(inv.supplierId, cur)

      for (const line of inv.lines) {
        const p = prodMap.get(line.productId)
        priceHistory.push({
          sku: p?.sku ?? line.productId,
          productName: p?.name ?? line.productId,
          supplierName: inv.supplier.name,
          invoiceNumber: inv.number,
          unitCost: money(line.unitCost),
          quantity: line.quantity,
          createdAt: inv.createdAt.toISOString(),
        })
      }
    }

    const supplierRows = suppliers.map((s) => {
      const stat = bySupplier.get(s.id)
      const spend = Number((stat?.spend ?? 0).toFixed(2))
      const paid = Number((stat?.paid ?? 0).toFixed(2))
      const st = storeMap.get(s.storeId)
      return {
        id: s.id,
        name: s.name,
        contact: s.contact,
        address: s.address,
        active: s.active,
        storeId: s.storeId,
        storeCode: st?.code ?? '',
        storeName: st?.name ?? '',
        invoiceCount: stat?.invoiceCount ?? 0,
        receivedCount: stat?.receivedCount ?? 0,
        draftCount: stat?.draftCount ?? 0,
        totalSpend: spend,
        totalPaid: paid,
        outstandingBalance: Number(Math.max(0, spend - paid).toFixed(2)),
        avgLeadDays:
          stat && stat.leadDaysCount > 0 ? Number((stat.leadDaysSum / stat.leadDaysCount).toFixed(1)) : null,
        lastInvoiceAt: stat?.lastInvoiceAt ?? null,
      }
    })

    res.json({
      summary: {
        totalSuppliers: suppliers.length,
        activeSuppliers: suppliers.filter((s) => s.active).length,
        totalInvoices: invoices.length,
        receivedInvoices,
        draftInvoices,
        totalSpend: Number(totalSpend.toFixed(2)),
        totalPaid: Number(totalPaid.toFixed(2)),
        outstandingBalance: Number(Math.max(0, totalSpend - totalPaid).toFixed(2)),
      },
      suppliers: supplierRows.sort((a, b) => b.totalSpend - a.totalSpend),
      priceHistory: priceHistory.slice(0, 80),
    })
  } catch (err) {
    next(zodError(err))
  }
})

/* ==================== 3. FINANCIAL INTELLIGENCE ==================== */
intelligenceRouter.get('/finance', async (req, res, next) => {
  try {
    const q = z
      .object({
        storeId: z.string().optional(),
        days: z.coerce.number().int().min(7).max(365).default(30),
      })
      .parse(req.query)

    const { storeFilter, storeWhere } = await resolveStoreFilter(req.user!, q.storeId)
    const since = new Date(Date.now() - q.days * 24 * 60 * 60 * 1000)

    const [stores, orders, expenses, supplierPayments, purchaseInvoices, codSubs, cogsLines] =
      await Promise.all([
        prisma.store.findMany({
          where: storeWhere,
          select: { id: true, code: true, name: true },
          orderBy: { code: 'asc' },
        }),
        prisma.order.findMany({
          where: { ...storeFilter, status: { not: 'cancelled' }, createdAt: { gte: since } },
          select: {
            id: true,
            storeId: true,
            total: true,
            paymentLabel: true,
            paymentStatus: true,
            codCollectedAmount: true,
            createdAt: true,
          },
        }),
        prisma.expense.findMany({
          where: { ...storeFilter, status: { in: ['approved', 'paid'] }, expenseDate: { gte: since } },
          select: { storeId: true, amount: true, expenseDate: true },
        }),
        prisma.supplierPayment.findMany({
          where: {
            paidAt: { gte: since },
            invoice: storeFilter,
          },
          select: { amount: true, paidAt: true },
        }),
        prisma.purchaseInvoice.findMany({
          where: { ...storeFilter, status: 'received' },
          select: {
            taxAmount: true,
            lines: { select: { quantity: true, unitCost: true } },
            payments: { select: { amount: true } },
          },
        }),
        prisma.codCashSubmission.findMany({
          where: { ...storeFilter, createdAt: { gte: since } },
          select: { storeId: true, amount: true, status: true },
        }),
        prisma.journalLine.findMany({
          where: {
            account: { code: '5000' },
            entry: { ...storeFilter, status: 'posted', entryDate: { gte: since } },
          },
          select: { debit: true, credit: true },
        }),
      ])

    let orderRevenue = 0
    let cashInflow = 0
    let receivablesOpen = 0
    let codCollected = 0

    const payMap = new Map<string, { method: string; count: number; total: number; paidTotal: number; unpaidTotal: number }>()
    const dayMap = new Map<string, { inflow: number; outflow: number }>()

    const addDay = (d: Date, field: 'inflow' | 'outflow', amt: number) => {
      const key = d.toISOString().slice(0, 10)
      const cur = dayMap.get(key) ?? { inflow: 0, outflow: 0 }
      cur[field] += amt
      dayMap.set(key, cur)
    }

    for (const o of orders) {
      const tot = money(o.total)
      orderRevenue += tot
      const isPaid = o.paymentStatus === 'paid'
      if (isPaid) {
        cashInflow += tot
        addDay(o.createdAt, 'inflow', tot)
      } else {
        receivablesOpen += tot
      }
      if (o.codCollectedAmount !== null) codCollected += money(o.codCollectedAmount)

      const rawMethod = (o.paymentLabel || 'Other').trim() || 'Other'
      const methodKey = rawMethod.toLowerCase()
      const displayMethod = methodKey === 'cash on delivery' ? 'Cash on Delivery' : rawMethod
      const cur = payMap.get(methodKey) ?? { method: displayMethod, count: 0, total: 0, paidTotal: 0, unpaidTotal: 0 }
      cur.count += 1
      cur.total += tot
      if (isPaid) cur.paidTotal += tot
      else cur.unpaidTotal += tot
      payMap.set(methodKey, cur)
    }

    let expensesTotal = 0
    for (const e of expenses) {
      const amt = money(e.amount)
      expensesTotal += amt
      addDay(e.expenseDate, 'outflow', amt)
    }

    let supplierPaidPeriod = 0
    for (const p of supplierPayments) {
      const amt = money(p.amount)
      supplierPaidPeriod += amt
      addDay(p.paidAt, 'outflow', amt)
    }

    const payablesOpen = purchaseInvoices.reduce((sum, inv) => {
      const invTotal =
        inv.lines.reduce((s, l) => s + money(l.unitCost) * l.quantity, 0) +
        (inv.taxAmount ? money(inv.taxAmount) : 0)
      const paid = inv.payments.reduce((s, p) => s + money(p.amount), 0)
      return sum + Math.max(0, invTotal - paid)
    }, 0)

    const codReconciled = codSubs
      .filter((c) => c.status === 'reconciled')
      .reduce((s, c) => s + money(c.amount), 0)
    const codPendingReconciliation = codSubs
      .filter((c) => c.status !== 'reconciled')
      .reduce((s, c) => s + money(c.amount), 0)

    const recordedCogs = cogsLines.reduce((s, l) => s + money(l.debit) - money(l.credit), 0)
    const cogsAvailable = recordedCogs > 0
    const recordedGrossProfit = cogsAvailable ? Number((orderRevenue - recordedCogs).toFixed(2)) : null

    const cashOutflow = Number((expensesTotal + supplierPaidPeriod).toFixed(2))
    const cashFlowTrend = [...dayMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, v]) => ({
        date,
        inflow: Number(v.inflow.toFixed(2)),
        outflow: Number(v.outflow.toFixed(2)),
        net: Number((v.inflow - v.outflow).toFixed(2)),
      }))

    const branchPerformance = stores.map((s) => {
      const bOrders = orders.filter((o) => o.storeId === s.id)
      const bRev = bOrders.reduce((sum, o) => sum + money(o.total), 0)
      const bExp = expenses.filter((e) => e.storeId === s.id).reduce((sum, e) => sum + money(e.amount), 0)
      const bUnpaid = bOrders.filter((o) => o.paymentStatus !== 'paid').length
      const bCodPending = codSubs
        .filter((c) => c.storeId === s.id && c.status !== 'reconciled')
        .reduce((sum, c) => sum + money(c.amount), 0)
      return {
        storeId: s.id,
        storeCode: s.code,
        storeName: s.name,
        revenue: Number(bRev.toFixed(2)),
        expenses: Number(bExp.toFixed(2)),
        netContribution: Number((bRev - bExp).toFixed(2)),
        unpaidOrders: bUnpaid,
        codPending: Number(bCodPending.toFixed(2)),
      }
    })

    res.json({
      days: q.days,
      summary: {
        orderRevenue: Number(orderRevenue.toFixed(2)),
        expensesTotal: Number(expensesTotal.toFixed(2)),
        supplierPaymentsTotal: Number(supplierPaidPeriod.toFixed(2)),
        cashInflow: Number(cashInflow.toFixed(2)),
        cashOutflow,
        netCashFlow: Number((cashInflow - cashOutflow).toFixed(2)),
        receivablesOpen: Number(receivablesOpen.toFixed(2)),
        payablesOpen: Number(payablesOpen.toFixed(2)),
        codCollected: Number(codCollected.toFixed(2)),
        codReconciled: Number(codReconciled.toFixed(2)),
        codPendingReconciliation: Number(codPendingReconciliation.toFixed(2)),
        recordedCogs: Number(recordedCogs.toFixed(2)),
        recordedGrossProfit,
        cogsAvailable,
      },
      cashFlowTrend,
      paymentBreakdown: [...payMap.values()].map((p) => ({
        ...p,
        total: Number(p.total.toFixed(2)),
        paidTotal: Number(p.paidTotal.toFixed(2)),
        unpaidTotal: Number(p.unpaidTotal.toFixed(2)),
      })),
      branchPerformance,
    })
  } catch (err) {
    next(zodError(err))
  }
})

/* ==================== 4. WORKFORCE & STAFF PERFORMANCE ==================== */
intelligenceRouter.get('/workforce', async (req, res, next) => {
  try {
    const q = z
      .object({
        storeId: z.string().optional(),
        days: z.coerce.number().int().min(7).max(365).default(30),
      })
      .parse(req.query)

    const { storeFilter, storeWhere } = await resolveStoreFilter(req.user!, q.storeId)
    const since = new Date(Date.now() - q.days * 24 * 60 * 60 * 1000)

    const auditWhere = { ...storeFilter, createdAt: { gte: since } }
    const [stores, assignments, shifts, prescriptions, riders, riderOrders, codSubs, auditLogs, totalAuditEvents] =
      await Promise.all([
        prisma.store.findMany({
          where: storeWhere,
          select: { id: true, code: true, name: true },
          orderBy: { code: 'asc' },
        }),
        prisma.storeAssignment.findMany({
          where: storeFilter,
          select: {
            id: true,
            storeId: true,
            deskRole: true,
            user: { select: { id: true, name: true, email: true, role: true } },
            store: { select: { code: true, name: true } },
          },
        }),
        prisma.cashShift.findMany({
          where: { ...storeFilter, openedAt: { gte: since } },
          orderBy: { openedAt: 'desc' },
        }),
        prisma.prescription.findMany({
          where: { ...storeFilter, submittedAt: { gte: since } },
          select: {
            id: true,
            storeId: true,
            status: true,
            reviewer: { select: { name: true } },
            reviewedAt: true,
            submittedAt: true,
          },
        }),
        prisma.rider.findMany({
          where: storeFilter,
          select: {
            id: true,
            name: true,
            storeId: true,
            active: true,
            approvalStatus: true,
            store: { select: { code: true, name: true } },
          },
        }),
        prisma.order.findMany({
          where: { ...storeFilter, riderId: { not: null }, createdAt: { gte: since } },
          select: {
            id: true,
            storeId: true,
            riderId: true,
            status: true,
            codCollectedAmount: true,
          },
        }),
        prisma.codCashSubmission.findMany({
          where: { ...storeFilter, createdAt: { gte: since } },
          select: { riderId: true, amount: true, status: true },
        }),
        prisma.auditLog.findMany({
          where: auditWhere,
          include: { actor: { select: { name: true, role: true } }, store: { select: { code: true, name: true } } },
          orderBy: { createdAt: 'desc' },
          take: 40,
        }),
        // KPI must reflect full period count; recentAudit list stays capped at 40.
        prisma.auditLog.count({ where: auditWhere }),
      ])

    const userNames = new Map<string, string>()
    assignments.forEach((a) => userNames.set(a.user.id, a.user.name))
    const storeNames = new Map<string, string>()
    stores.forEach((s) => storeNames.set(s.id, s.name))

    const shiftSummaryMap = new Map<
      string,
      {
        key: string
        staffName: string
        storeName: string
        shiftCount: number
        openCount: number
        openingTotal: number
        varianceTotal: number
        lastShiftAt: string
      }
    >()
    for (const sh of shifts) {
      const staffName = (sh.openedById && userNames.get(sh.openedById)) || 'Staff member'
      const storeName = storeNames.get(sh.storeId) || sh.storeId
      const key = `${sh.storeId}|${staffName}`
      const cur = shiftSummaryMap.get(key) ?? {
        key,
        staffName,
        storeName,
        shiftCount: 0,
        openCount: 0,
        openingTotal: 0,
        varianceTotal: 0,
        lastShiftAt: sh.openedAt.toISOString(),
      }
      cur.shiftCount += 1
      if (sh.status === 'open') cur.openCount += 1
      cur.openingTotal += money(sh.openingCash)
      cur.varianceTotal += sh.variance !== null ? money(sh.variance) : 0
      shiftSummaryMap.set(key, cur)
    }

    const rxMap = new Map<
      string,
      { reviewer: string; reviewedCount: number; approvedCount: number; rejectedCount: number; avgMinutesSum: number; avgMinutesCount: number }
    >()
    let pendingRxCount = 0
    for (const rx of prescriptions) {
      if (rx.status === 'pending') {
        pendingRxCount += 1
        continue
      }
      const reviewer = rx.reviewer?.name?.trim() || 'Pharmacist'
      const cur = rxMap.get(reviewer) ?? {
        reviewer,
        reviewedCount: 0,
        approvedCount: 0,
        rejectedCount: 0,
        avgMinutesSum: 0,
        avgMinutesCount: 0,
      }
      cur.reviewedCount += 1
      if (rx.status === 'approved') cur.approvedCount += 1
      if (rx.status === 'rejected') cur.rejectedCount += 1
      if (rx.reviewedAt) {
        const mins = Math.max(0, (rx.reviewedAt.getTime() - rx.submittedAt.getTime()) / 60000)
        cur.avgMinutesSum += mins
        cur.avgMinutesCount += 1
      }
      rxMap.set(reviewer, cur)
    }

    const riderPerf = riders.map((r) => {
      const orders = riderOrders.filter((o) => o.riderId === r.id)
      const delivered = orders.filter((o) => o.status === 'delivered').length
      const cancelled = orders.filter((o) => o.status === 'cancelled').length
      const codCollected = orders.reduce((s, o) => s + (o.codCollectedAmount !== null ? money(o.codCollectedAmount) : 0), 0)
      const codReconciled = codSubs
        .filter((c) => c.riderId === r.id && c.status === 'reconciled')
        .reduce((s, c) => s + money(c.amount), 0)
      return {
        riderId: r.id,
        name: r.name,
        storeName: r.store?.name ?? 'Unassigned',
        active: r.active,
        approvalStatus: r.approvalStatus,
        assignedCount: orders.length,
        deliveredCount: delivered,
        cancelledCount: cancelled,
        completionRate: orders.length > 0 ? Math.round((delivered / orders.length) * 100) : null,
        codCollectedTotal: Number(codCollected.toFixed(2)),
        codReconciledTotal: Number(codReconciled.toFixed(2)),
      }
    })

    const branchWorkforce = stores.map((s) => ({
      storeId: s.id,
      storeCode: s.code,
      storeName: s.name,
      staffCount: assignments.filter((a) => a.storeId === s.id).length,
      shiftsCount: shifts.filter((sh) => sh.storeId === s.id).length,
      ridersCount: riders.filter((r) => r.storeId === s.id).length,
      deliveredCount: riderOrders.filter((o) => o.storeId === s.id && o.status === 'delivered').length,
    }))

    res.json({
      days: q.days,
      summary: {
        totalStaff: assignments.length,
        totalShifts: shifts.length,
        openShifts: shifts.filter((s) => s.status === 'open').length,
        totalRxProcessed: prescriptions.filter((p) => p.status !== 'pending').length,
        pendingRxCount,
        totalRiders: riders.length,
        totalDeliveries: riderOrders.filter((o) => o.status === 'delivered').length,
        cancelledDeliveries: riderOrders.filter((o) => o.status === 'cancelled').length,
        totalAuditEvents,
      },
      shifts: [...shiftSummaryMap.values()],
      pharmacistWorkload: [...rxMap.values()].map((p) => ({
        reviewer: p.reviewer,
        reviewedCount: p.reviewedCount,
        approvedCount: p.approvedCount,
        rejectedCount: p.rejectedCount,
        avgReviewMinutes: p.avgMinutesCount > 0 ? Number((p.avgMinutesSum / p.avgMinutesCount).toFixed(1)) : null,
      })),
      riderPerformance: riderPerf.sort((a, b) => b.deliveredCount - a.deliveredCount || b.assignedCount - a.assignedCount),
      branchWorkforce,
      recentAudit: auditLogs.map((a) => ({
        id: a.id,
        actorName: a.actor?.name ?? 'System',
        actorRole: a.actor?.role ?? 'SYSTEM',
        storeName: a.store?.name ?? 'All',
        action: a.action,
        detail: a.detail,
        createdAt: a.createdAt.toISOString(),
      })),
    })
  } catch (err) {
    next(zodError(err))
  }
})
