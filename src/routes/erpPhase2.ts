import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { dec, money } from '../services/money.js'
import { dec2, ensureDefaultAccounts, postSalesReturnCogsJournal, postSalesReturnJournal } from '../services/accounting.js'
import { notifyCustomer } from '../services/notifications.js'
import { assertStoreAccess, canManageOrders, resolveAuthorizedStores, writeAudit } from '../services/permissions.js'

const execFileAsync = promisify(execFile)
const PRIVATE_BACKUP_DIR = path.resolve('private-backups')
const PG_CONTAINER = 'pharmacy-backend--db-1'

function runDockerWithStdin(args: string[], inputBuf: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('docker', args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout.on('data', (c) => out.push(Buffer.from(c)))
    child.stderr.on('data', (c) => err.push(Buffer.from(c)))
    child.on('error', reject)
    child.on('close', (code) => {
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'))
      else reject(new Error(Buffer.concat(err).toString('utf8') || `docker exited with ${code}`))
    })
    child.stdin.end(inputBuf)
  })
}

export const erpPhase2Router = Router()
erpPhase2Router.use(requireAuth, requireRole('ADMIN', 'STAFF'))

function zodError(err: unknown) {
  return err instanceof z.ZodError
    ? new HttpError(400, err.issues[0]?.message || 'Invalid request')
    : err
}

/* =========================== RACK / SHELF / BIN =========================== */

erpPhase2Router.get('/racks', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()
    const q = String(req.query.q ?? '').trim()
    if (!storeId) throw new HttpError(400, 'Select a pharmacy branch first')
    await assertStoreAccess(req.user!, storeId)

    const products = await prisma.product.findMany({
      where: {
        storeId,
        ...(q
          ? {
              OR: [
                { name: { contains: q, mode: 'insensitive' } },
                { sku: { contains: q, mode: 'insensitive' } },
                { rackLocation: { contains: q, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        storeId: true,
        name: true,
        sku: true,
        stock: true,
        batch: true,
        expiry: true,
        rackLocation: true,
      },
      orderBy: { name: 'asc' },
      take: 200,
    })

    res.json({ items: products })
  } catch (error) {
    next(error)
  }
})

erpPhase2Router.patch('/racks/:productId', async (req, res, next) => {
  try {
    const body = z
      .object({
        rackLocation: z.string().trim().max(120),
      })
      .parse(req.body)

    const existing = await prisma.product.findUnique({ where: { id: req.params.productId } })
    if (!existing) throw new HttpError(404, 'Product not found')
    await assertStoreAccess(req.user!, existing.storeId)

    const updated = await prisma.product.update({
      where: { id: existing.id },
      data: { rackLocation: body.rackLocation },
      select: {
        id: true,
        storeId: true,
        name: true,
        sku: true,
        stock: true,
        batch: true,
        expiry: true,
        rackLocation: true,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: existing.storeId,
      action: 'product.rack_updated',
      detail: `Updated rack location for ${existing.name} (${existing.sku}) to "${body.rackLocation || 'Unassigned'}"`,
      meta: { productId: existing.id, rackLocation: body.rackLocation },
    }).catch(() => undefined)

    res.json({ item: updated })
  } catch (error) {
    next(zodError(error))
  }
})

/* ============================= SALES RETURNS ============================= */

erpPhase2Router.get('/returns', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()
    if (storeId) {
      await assertStoreAccess(req.user!, storeId)
    } else if (req.user!.role !== 'ADMIN') {
      throw new HttpError(400, 'Select a pharmacy branch first')
    }

    const rows = await prisma.salesReturn.findMany({
      where: storeId ? { storeId } : undefined,
      orderBy: { createdAt: 'desc' },
      take: 100,
    })

    res.json({
      items: rows.map((r) => ({
        ...r,
        refundAmount: money(r.refundAmount),
      })),
    })
  } catch (error) {
    next(error)
  }
})

erpPhase2Router.post('/returns', async (req, res, next) => {
  try {
    const body = z
      .object({
        orderNumber: z.string().trim().min(1),
        reason: z.string().trim().min(2).max(240),
        restock: z.boolean().default(true),
        items: z
          .array(
            z.object({
              productId: z.string().min(1),
              quantity: z.number().int().positive().max(999),
            }),
          )
          .min(1, 'Select at least one item to return'),
      })
      .parse(req.body)

    const order = await prisma.order.findUnique({
      where: { number: body.orderNumber },
      include: { items: true },
    })
    if (!order) throw new HttpError(404, `Order ${body.orderNumber} not found`)
    if (order.status === 'cancelled') {
      throw new HttpError(400, 'Cancelled orders cannot have partial sales returns')
    }

    const access = await assertStoreAccess(req.user!, order.storeId, {
      roles: ['OWNER', 'STORE_MANAGER', 'PHARMACIST', 'ORDER_STAFF'],
    })
    if (req.user!.role !== 'ADMIN' && !canManageOrders(access.deskRole) && access.deskRole !== 'PHARMACIST') {
      throw new HttpError(403, 'You do not have permission to process sales returns')
    }

    const priorReturns = await prisma.salesReturn.findMany({ where: { orderId: order.id } })
    const alreadyReturned = new Map<string, number>()
    for (const pr of priorReturns) {
      const list = Array.isArray(pr.items) ? (pr.items as Array<{ productId?: string; quantity?: number }>) : []
      for (const entry of list) {
        if (entry.productId && entry.quantity) {
          alreadyReturned.set(entry.productId, (alreadyReturned.get(entry.productId) ?? 0) + Number(entry.quantity))
        }
      }
    }

    const returnLines = body.items.map((reqItem) => {
      const orderItem = order.items.find((oi) => oi.productId === reqItem.productId)
      if (!orderItem || !orderItem.productId) {
        throw new HttpError(400, 'Returned item does not match an item in this order')
      }
      const prevQty = alreadyReturned.get(orderItem.productId) ?? 0
      const maxReturnable = orderItem.quantity - prevQty
      if (reqItem.quantity > maxReturnable) {
        throw new HttpError(
          409,
          `Only ${Math.max(0, maxReturnable)} unit(s) of ${orderItem.name} remain returnable`,
        )
      }
      const unitPrice = money(orderItem.unitPrice)
      const unitCost = orderItem.unitCost != null ? Math.max(0, money(orderItem.unitCost)) : 0
      return {
        productId: orderItem.productId,
        name: orderItem.name,
        sku: orderItem.sku,
        quantity: reqItem.quantity,
        unitPrice,
        unitCost,
        lineTotal: Math.round(unitPrice * reqItem.quantity * 100) / 100,
        lineCost: Math.round(unitCost * reqItem.quantity * 100) / 100,
      }
    })

    const refundAmount = Math.round(returnLines.reduce((s, l) => s + l.lineTotal, 0) * 100) / 100

    const created = await prisma.$transaction(async (tx) => {
      let totalReturnCost = 0
      if (body.restock) {
        for (const line of returnLines) {
          totalReturnCost += line.lineCost
          await tx.product.update({
            where: { id: line.productId },
            data: { stock: { increment: line.quantity } },
          })
          const latestBatch = await tx.inventoryBatch.findFirst({
            where: { productId: line.productId },
            orderBy: { expiry: 'desc' },
          })
          if (latestBatch) {
            await tx.inventoryBatch.update({
              where: { id: latestBatch.id },
              data: { quantity: { increment: line.quantity } },
            })
          }
          await tx.stockMovement.create({
            data: {
              productId: line.productId,
              storeId: order.storeId,
              quantity: line.quantity,
              reason: 'restock',
              note: `Sales return for ${order.number}: ${body.reason}`,
              unitCost: line.unitCost > 0 ? dec2(line.unitCost) : undefined,
              userId: req.user!.id,
            },
          })
        }
      }

      const count = await tx.salesReturn.count()
      const returnNumber = `RET-${1000 + count + 1}`

      const orderTaxRate = order.taxRate ? money(order.taxRate) : 0
      const returnTaxAmount =
        orderTaxRate > 0 ? Math.round((refundAmount - refundAmount / (1 + orderTaxRate / 100)) * 100) / 100 : 0

      const createdReturn = await tx.salesReturn.create({
        data: {
          returnNumber,
          orderId: order.id,
          orderNumber: order.number,
          storeId: order.storeId,
          customerId: order.customerId,
          processedById: req.user!.id,
          reason: body.reason,
          refundAmount: dec(refundAmount),
          taxRate: orderTaxRate > 0 ? dec2(orderTaxRate) : null,
          taxAmount: returnTaxAmount > 0 ? dec2(returnTaxAmount) : null,
          restocked: body.restock,
          items: returnLines,
        },
      })

      // If this was a Credit / Khata order, post a return_credit entry reducing the customer balance.
      const creditSaleEntry = await tx.creditLedgerEntry.findFirst({
        where: { orderId: order.id, entryType: 'credit_sale' },
        select: { accountId: true },
      })
      if (creditSaleEntry) {
        const account = await tx.customerCreditAccount.findUnique({ where: { id: creditSaleEntry.accountId } })
        if (account && account.currentBalance.gt(0)) {
          const creditApplied = account.currentBalance.lt(dec(refundAmount))
            ? account.currentBalance
            : dec(refundAmount)
          const nextBalance = account.currentBalance.minus(creditApplied).toDecimalPlaces(2)
          const now = new Date()
          await tx.creditLedgerEntry.create({
            data: {
              accountId: account.id,
              storeId: order.storeId,
              entryType: 'return_credit',
              debit: dec(0),
              credit: creditApplied,
              balanceAfter: nextBalance,
              orderId: order.id,
              orderNumber: order.number,
              salesReturnId: createdReturn.id,
              reference: returnNumber,
              notes: `Sales return ${returnNumber}: ${body.reason}`,
              createdById: req.user!.id,
              occurredAt: now,
            },
          })
          await tx.customerCreditAccount.update({
            where: { id: account.id },
            data: { currentBalance: nextBalance, lastTransactionAt: now },
          })
        }
      }

      await postSalesReturnJournal(tx, {
        storeId: order.storeId,
        returnId: createdReturn.id,
        returnNumber: createdReturn.returnNumber,
        orderNumber: order.number,
        refundAmount: dec(refundAmount),
        taxAmount: returnTaxAmount > 0 ? dec2(returnTaxAmount) : undefined,
        creditedToKhata: Boolean(creditSaleEntry),
        userId: req.user!.id,
      })

      if (body.restock && totalReturnCost > 0) {
        await postSalesReturnCogsJournal(tx, {
          storeId: order.storeId,
          returnId: createdReturn.id,
          returnNumber: createdReturn.returnNumber,
          orderNumber: order.number,
          totalCost: dec2(totalReturnCost),
          userId: req.user!.id,
        })
      }

      return createdReturn
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: order.storeId,
      action: 'order.sales_return',
      detail: `Processed ${created.returnNumber} for ${order.number} (${refundAmount.toFixed(2)})`,
      meta: { returnNumber: created.returnNumber, orderNumber: order.number, refundAmount, restocked: body.restock },
    }).catch(() => undefined)

    await notifyCustomer({
      customerId: order.customerId,
      type: 'refund',
      title: 'Refund update',
      body: `A return was processed for ${order.number}. Open the order for details.`,
      data: {
        orderNumber: order.number,
        returnNumber: created.returnNumber,
        kind: 'sales_return',
      },
    })

    res.status(201).json({
      item: {
        ...created,
        refundAmount: money(created.refundAmount),
      },
    })
  } catch (error) {
    next(zodError(error))
  }
})


/* =========================== SHIFTS & DAY CLOSING =========================== */

async function computeShiftLiveTotals(storeId: string, openedAt: Date, openingCash: number) {
  const [cashOrders, returns, cashRecoveries] = await Promise.all([
    prisma.order.findMany({
      where: {
        storeId,
        status: { not: 'cancelled' },
        createdAt: { gte: openedAt },
      },
      select: { total: true, paymentLabel: true, channel: true },
    }),
    prisma.salesReturn.findMany({
      where: { storeId, createdAt: { gte: openedAt } },
      select: { refundAmount: true },
    }),
    prisma.creditLedgerEntry.aggregate({
      where: {
        storeId,
        entryType: 'payment',
        paymentMethod: 'Cash',
        occurredAt: { gte: openedAt },
      },
      _sum: { credit: true },
    }),
  ])

  const cashOrderSales = cashOrders
    .filter((o) => !/credit|khata/i.test(o.paymentLabel) && /cash|pos/i.test(`${o.paymentLabel} ${o.channel}`))
    .reduce((sum, o) => sum + money(o.total), 0)
  const khataCashRecoveries = money(cashRecoveries._sum.credit ?? 0)
  const cashSales = cashOrderSales + khataCashRecoveries
  const refundsTotal = returns.reduce((sum, r) => sum + money(r.refundAmount), 0)
  const expectedCash = Math.round((openingCash + cashSales - refundsTotal) * 100) / 100

  return {
    cashSales: Math.round(cashSales * 100) / 100,
    refundsTotal: Math.round(refundsTotal * 100) / 100,
    expectedCash,
  }
}

erpPhase2Router.get('/shifts', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()
    if (!storeId) throw new HttpError(400, 'Select a pharmacy branch first')
    await assertStoreAccess(req.user!, storeId)

    const shifts = await prisma.cashShift.findMany({
      where: { storeId },
      orderBy: { openedAt: 'desc' },
      take: 30,
    })

    const mapped = await Promise.all(
      shifts.map(async (s) => {
        if (s.status === 'open') {
          const live = await computeShiftLiveTotals(s.storeId, s.openedAt, money(s.openingCash))
          return {
            ...s,
            openingCash: money(s.openingCash),
            cashSales: live.cashSales,
            refundsTotal: live.refundsTotal,
            expectedCash: live.expectedCash,
            countedCash: null,
            variance: null,
          }
        }
        return {
          ...s,
          openingCash: money(s.openingCash),
          cashSales: money(s.cashSales),
          refundsTotal: money(s.refundsTotal),
          expectedCash: money(s.expectedCash),
          countedCash: s.countedCash != null ? money(s.countedCash) : null,
          variance: s.variance != null ? money(s.variance) : null,
        }
      }),
    )

    res.json({ items: mapped })
  } catch (error) {
    next(error)
  }
})

erpPhase2Router.post('/shifts/open', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        openingCash: z.number().min(0).max(10_000_000),
        notes: z.string().trim().max(240).optional(),
      })
      .parse(req.body)

    await assertStoreAccess(req.user!, body.storeId)

    const existingOpen = await prisma.cashShift.findFirst({
      where: { storeId: body.storeId, status: 'open' },
    })
    if (existingOpen) {
      throw new HttpError(409, 'An open shift already exists for this branch. Close it before opening a new one.')
    }

    const created = await prisma.cashShift.create({
      data: {
        storeId: body.storeId,
        openedById: req.user!.id,
        status: 'open',
        openingCash: dec(body.openingCash),
        expectedCash: dec(body.openingCash),
        notes: body.notes ?? '',
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: body.storeId,
      action: 'shift.opened',
      detail: `Opened shift with opening cash ${body.openingCash.toFixed(2)}`,
      meta: { shiftId: created.id, openingCash: body.openingCash },
    }).catch(() => undefined)

    res.status(201).json({
      item: {
        ...created,
        openingCash: money(created.openingCash),
        cashSales: 0,
        refundsTotal: 0,
        expectedCash: money(created.expectedCash),
        countedCash: null,
        variance: null,
      },
    })
  } catch (error) {
    next(zodError(error))
  }
})


erpPhase2Router.post('/shifts/:id/close', async (req, res, next) => {
  try {
    const body = z
      .object({
        countedCash: z.number().min(0).max(10_000_000),
        notes: z.string().trim().max(240).optional(),
      })
      .parse(req.body)

    const shift = await prisma.cashShift.findUnique({ where: { id: req.params.id } })
    if (!shift) throw new HttpError(404, 'Shift not found')
    if (shift.status !== 'open') throw new HttpError(409, 'Shift is already closed')
    await assertStoreAccess(req.user!, shift.storeId)

    const live = await computeShiftLiveTotals(shift.storeId, shift.openedAt, money(shift.openingCash))
    const variance = Math.round((body.countedCash - live.expectedCash) * 100) / 100

    const closed = await prisma.cashShift.update({
      where: { id: shift.id },
      data: {
        status: 'closed',
        closedById: req.user!.id,
        closedAt: new Date(),
        cashSales: dec(live.cashSales),
        refundsTotal: dec(live.refundsTotal),
        expectedCash: dec(live.expectedCash),
        countedCash: dec(body.countedCash),
        variance: dec(variance),
        notes: body.notes ?? shift.notes,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: shift.storeId,
      action: 'shift.closed',
      detail: `Closed shift (expected ${live.expectedCash.toFixed(2)}, counted ${body.countedCash.toFixed(2)}, variance ${variance.toFixed(2)})`,
      meta: { shiftId: shift.id, expectedCash: live.expectedCash, countedCash: body.countedCash, variance },
    }).catch(() => undefined)

    res.json({
      item: {
        ...closed,
        openingCash: money(closed.openingCash),
        cashSales: money(closed.cashSales),
        refundsTotal: money(closed.refundsTotal),
        expectedCash: money(closed.expectedCash),
        countedCash: money(closed.countedCash ?? 0),
        variance: money(closed.variance ?? 0),
      },
    })
  } catch (error) {
    next(zodError(error))
  }
})

/* =========================== DOCTOR CRM =========================== */

erpPhase2Router.get('/doctors', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()
    const q = String(req.query.q ?? '').trim()
    if (!storeId) throw new HttpError(400, 'Select a pharmacy branch first')
    await assertStoreAccess(req.user!, storeId)

    const doctors = await prisma.doctor.findMany({
      where: {
        storeId,
        ...(q
          ? {
              OR: [
                { name: { contains: q, mode: 'insensitive' } },
                { specialty: { contains: q, mode: 'insensitive' } },
                { clinic: { contains: q, mode: 'insensitive' } },
                { phone: { contains: q, mode: 'insensitive' } },
                { licenseNo: { contains: q, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      include: {
        referrals: { orderBy: { referredAt: 'desc' }, take: 15 },
      },
      orderBy: [{ active: 'desc' }, { name: 'asc' }],
      take: 200,
    })

    const agg = await prisma.doctorReferral.groupBy({
      by: ['doctorId'],
      where: { storeId },
      _count: { id: true },
      _sum: { orderAmount: true },
    })
    const aggMap = new Map(
      agg.map((a) => [a.doctorId, { count: a._count.id, totalAmount: money(a._sum.orderAmount ?? 0) }]),
    )

    res.json({
      items: doctors.map((d) => {
        const stats = aggMap.get(d.id) ?? { count: 0, totalAmount: 0 }
        const commissionPct = money(d.commissionPct)
        const estimatedCommission = Math.round(stats.totalAmount * (commissionPct / 100) * 100) / 100
        return {
          ...d,
          commissionPct,
          referralCount: stats.count,
          referralVolume: stats.totalAmount,
          estimatedCommission,
          referrals: d.referrals.map((r) => ({
            ...r,
            orderAmount: money(r.orderAmount),
          })),
        }
      }),
    })
  } catch (error) {
    next(error)
  }
})

erpPhase2Router.post('/doctors', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        name: z.string().trim().min(2, 'Doctor name is required').max(120),
        specialty: z.string().trim().max(120).default(''),
        clinic: z.string().trim().max(160).default(''),
        phone: z.string().trim().max(40).default(''),
        email: z.string().trim().max(120).default(''),
        licenseNo: z.string().trim().max(80).default(''),
        commissionPct: z.number().min(0).max(50).default(0),
        notes: z.string().trim().max(500).default(''),
      })
      .parse(req.body)

    await assertStoreAccess(req.user!, body.storeId, { roles: ['OWNER', 'STORE_MANAGER', 'PHARMACIST'] })

    const created = await prisma.doctor.create({
      data: {
        storeId: body.storeId,
        name: body.name,
        specialty: body.specialty,
        clinic: body.clinic,
        phone: body.phone,
        email: body.email,
        licenseNo: body.licenseNo,
        commissionPct: dec2(body.commissionPct),
        notes: body.notes,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: body.storeId,
      action: 'doctor.created',
      detail: `Added doctor ${created.name}${created.specialty ? ` (${created.specialty})` : ''}`,
      meta: { doctorId: created.id },
    }).catch(() => undefined)

    res.status(201).json({ item: { ...created, commissionPct: money(created.commissionPct) } })
  } catch (error) {
    next(zodError(error))
  }
})

erpPhase2Router.patch('/doctors/:id', async (req, res, next) => {
  try {
    const body = z
      .object({
        name: z.string().trim().min(2).max(120).optional(),
        specialty: z.string().trim().max(120).optional(),
        clinic: z.string().trim().max(160).optional(),
        phone: z.string().trim().max(40).optional(),
        email: z.string().trim().max(120).optional(),
        licenseNo: z.string().trim().max(80).optional(),
        commissionPct: z.number().min(0).max(50).optional(),
        notes: z.string().trim().max(500).optional(),
        active: z.boolean().optional(),
      })
      .parse(req.body)

    const existing = await prisma.doctor.findUnique({ where: { id: String(req.params.id) } })
    if (!existing) throw new HttpError(404, 'Doctor not found')
    await assertStoreAccess(req.user!, existing.storeId, { roles: ['OWNER', 'STORE_MANAGER', 'PHARMACIST'] })

    const updated = await prisma.doctor.update({
      where: { id: existing.id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.specialty !== undefined ? { specialty: body.specialty } : {}),
        ...(body.clinic !== undefined ? { clinic: body.clinic } : {}),
        ...(body.phone !== undefined ? { phone: body.phone } : {}),
        ...(body.email !== undefined ? { email: body.email } : {}),
        ...(body.licenseNo !== undefined ? { licenseNo: body.licenseNo } : {}),
        ...(body.commissionPct !== undefined ? { commissionPct: dec2(body.commissionPct) } : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
        ...(body.active !== undefined ? { active: body.active } : {}),
      },
    })

    res.json({ item: { ...updated, commissionPct: money(updated.commissionPct) } })
  } catch (error) {
    next(zodError(error))
  }
})

erpPhase2Router.post('/doctors/:id/referrals', async (req, res, next) => {
  try {
    const body = z
      .object({
        patientName: z.string().trim().min(2, 'Patient name is required').max(120),
        patientPhone: z.string().trim().max(40).default(''),
        prescriptionNo: z.string().trim().max(80).default(''),
        orderAmount: z.number().min(0).max(10000000).default(0),
        notes: z.string().trim().max(300).default(''),
      })
      .parse(req.body)

    const doctor = await prisma.doctor.findUnique({ where: { id: String(req.params.id) } })
    if (!doctor) throw new HttpError(404, 'Doctor not found')
    await assertStoreAccess(req.user!, doctor.storeId, { roles: ['OWNER', 'STORE_MANAGER', 'PHARMACIST'] })

    const referral = await prisma.doctorReferral.create({
      data: {
        doctorId: doctor.id,
        storeId: doctor.storeId,
        patientName: body.patientName,
        patientPhone: body.patientPhone,
        prescriptionNo: body.prescriptionNo,
        orderAmount: dec2(body.orderAmount),
        notes: body.notes,
        createdById: req.user!.id,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: doctor.storeId,
      action: 'doctor.referral_logged',
      detail: `Logged referral for ${doctor.name}: ${body.patientName}`,
      meta: { doctorId: doctor.id, referralId: referral.id },
    }).catch(() => undefined)

    res.status(201).json({ item: { ...referral, orderAmount: money(referral.orderAmount) } })
  } catch (error) {
    next(zodError(error))
  }
})

/* =========================== TAX REPORTS =========================== */

erpPhase2Router.get('/tax-reports', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()
    if (!storeId) throw new HttpError(400, 'Select a pharmacy branch first')
    await assertStoreAccess(req.user!, storeId, { roles: ['OWNER', 'STORE_MANAGER', 'PHARMACIST'] })

    const gstRate = Math.min(35, Math.max(0, Number(req.query.gstRate ?? 18) || 0))
    const fromRaw = req.query.from ? new Date(String(req.query.from)) : null
    const toRaw = req.query.to ? new Date(String(req.query.to)) : null
    const dateWhere: { gte?: Date; lte?: Date } = {}
    if (fromRaw && !Number.isNaN(fromRaw.getTime())) dateWhere.gte = fromRaw
    if (toRaw && !Number.isNaN(toRaw.getTime())) {
      const end = new Date(toRaw)
      end.setHours(23, 59, 59, 999)
      dateWhere.lte = end
    }
    const createdAtFilter = Object.keys(dateWhere).length ? dateWhere : undefined

    const [orders, returns, purchases] = await Promise.all([
      prisma.order.findMany({
        where: {
          storeId,
          status: { not: 'cancelled' },
          ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: 300,
        select: {
          id: true,
          number: true,
          channel: true,
          total: true,
          taxRate: true,
          taxAmount: true,
          createdAt: true,
          customer: { select: { name: true } },
        },
      }),
      prisma.salesReturn.findMany({
        where: {
          storeId,
          ...(createdAtFilter ? { createdAt: createdAtFilter } : {}),
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: { id: true, orderNumber: true, refundAmount: true, taxRate: true, taxAmount: true, createdAt: true },
      }),
      prisma.purchaseInvoice.findMany({
        where: {
          storeId,
          status: 'received',
          ...(createdAtFilter ? { receivedAt: createdAtFilter } : {}),
        },
        include: { lines: true, supplier: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
    ])

    await prisma.$transaction((tx) => ensureDefaultAccounts(tx, storeId))
    const taxAccounts = await prisma.account.findMany({
      where: { storeId, code: { in: ['1230', '2110', '5150'] } },
      select: { id: true, code: true },
    })
    const taxAccMap = new Map(taxAccounts.map((a) => [a.code, a.id]))
    const glAggs = await Promise.all(
      ['1230', '2110', '5150'].map(async (code) => {
        const accId = taxAccMap.get(code)
        if (!accId) return { code, debit: 0, credit: 0 }
        const sum = await prisma.journalLine.aggregate({
          where: { accountId: accId, entry: { storeId, status: 'posted' } },
          _sum: { debit: true, credit: true },
        })
        return { code, debit: money(sum._sum?.debit ?? 0), credit: money(sum._sum?.credit ?? 0) }
      }),
    )

    const round2 = (n: number) => Math.round(n * 100) / 100
    const divisor = 1 + gstRate / 100
    let recordedTaxCount = 0
    let estimatedTaxCount = 0

    const salesRows = orders.map((o) => {
      const gross = money(o.total)
      const hasRecorded = o.taxAmount != null
      if (hasRecorded) recordedTaxCount++
      else estimatedTaxCount++
      const outputTax = hasRecorded ? money(o.taxAmount) : round2(gross - gross / divisor)
      const taxable = round2(gross - outputTax)
      return {
        id: o.id,
        reference: o.number,
        channel: o.channel,
        party: o.customer?.name ?? 'Walk-in Customer',
        date: o.createdAt.toISOString(),
        grossAmount: gross,
        taxableAmount: taxable,
        taxAmount: outputTax,
        taxSource: hasRecorded ? 'recorded' : 'estimated',
      }
    })

    const returnRows = returns.map((r) => {
      const gross = money(r.refundAmount)
      const hasRecorded = r.taxAmount != null
      const taxCredit = hasRecorded ? money(r.taxAmount) : round2(gross - gross / divisor)
      const taxable = round2(gross - taxCredit)
      return {
        id: r.id,
        reference: r.orderNumber,
        date: r.createdAt.toISOString(),
        grossAmount: gross,
        taxableAmount: taxable,
        taxAmount: taxCredit,
        taxSource: hasRecorded ? 'recorded' : 'estimated',
      }
    })

    const purchaseRows = purchases.map((p) => {
      const baseCost = round2(p.lines.reduce((s, l) => s + l.quantity * money(l.unitCost), 0))
      const hasRecorded = p.taxAmount != null
      if (hasRecorded) recordedTaxCount++
      else estimatedTaxCount++
      const inputTax = hasRecorded ? money(p.taxAmount) : round2(baseCost - baseCost / divisor)
      const taxable = hasRecorded ? baseCost : round2(baseCost - inputTax)
      const gross = hasRecorded ? round2(baseCost + inputTax) : baseCost
      return {
        id: p.id,
        reference: p.number,
        party: p.supplier.name,
        date: (p.receivedAt ?? p.createdAt).toISOString(),
        grossAmount: gross,
        taxableAmount: taxable,
        taxAmount: inputTax,
        taxSource: hasRecorded ? 'recorded' : 'estimated',
      }
    })

    const grossSales = round2(salesRows.reduce((s, r) => s + r.grossAmount, 0))
    const outputTax = round2(salesRows.reduce((s, r) => s + r.taxAmount, 0))
    const returnsTotal = round2(returnRows.reduce((s, r) => s + r.grossAmount, 0))
    const returnsTaxCredit = round2(returnRows.reduce((s, r) => s + r.taxAmount, 0))
    const netOutputTax = round2(outputTax - returnsTaxCredit)
    const purchasesTotal = round2(purchaseRows.reduce((s, r) => s + r.grossAmount, 0))
    const inputTaxCredit = round2(purchaseRows.reduce((s, r) => s + r.taxAmount, 0))
    const netTaxPayable = round2(netOutputTax - inputTaxCredit)

    const gl2110 = glAggs.find((g) => g.code === '2110')
    const gl1230 = glAggs.find((g) => g.code === '1230')
    const gl5150 = glAggs.find((g) => g.code === '5150')
    const glOutputTaxLiability = round2((gl2110?.credit ?? 0) - (gl2110?.debit ?? 0))
    const glInputTaxCredit = round2((gl1230?.debit ?? 0) - (gl1230?.credit ?? 0))
    const glTaxAdjustments = round2((gl5150?.debit ?? 0) - (gl5150?.credit ?? 0))
    const glNetTaxPayable = round2(glOutputTaxLiability - glInputTaxCredit - glTaxAdjustments)

    res.json({
      gstRate,
      summary: {
        grossSales,
        outputTax,
        returnsTotal,
        returnsTaxCredit,
        netOutputTax,
        purchasesTotal,
        inputTaxCredit,
        netTaxPayable,
        orderCount: salesRows.length,
        returnCount: returnRows.length,
        purchaseCount: purchaseRows.length,
        recordedTaxCount,
        estimatedTaxCount,
      },
      glReconciliation: {
        glOutputTaxLiability,
        glInputTaxCredit,
        glTaxAdjustments,
        glNetTaxPayable,
      },
      salesRows,
      purchaseRows,
    })
  } catch (error) {
    next(error)
  }
})

/* =========================== BACKUP / SYNC =========================== */

async function assertBackupAccess(req: { user?: { id: string; role: string } }, rawStoreId?: string) {
  if (req.user!.role === 'ADMIN') return
  const storeId = (rawStoreId ?? '').trim()
  if (!storeId) throw new HttpError(403, 'Owner or Admin access required')
  await assertStoreAccess(req.user as any, storeId, { roles: ['OWNER'] })
}

erpPhase2Router.get('/backup/status', async (req, res, next) => {
  try {
    await assertBackupAccess(req, req.query.storeId ? String(req.query.storeId) : undefined)

    const [
      stores,
      products,
      batches,
      orders,
      prescriptions,
      customers,
      suppliers,
      doctors,
      creditAccounts,
      journalEntries,
      migrations,
      history,
    ] = await Promise.all([
      prisma.store.count(),
      prisma.product.count(),
      prisma.inventoryBatch.count(),
      prisma.order.count(),
      prisma.prescription.count(),
      prisma.user.count({ where: { role: 'CUSTOMER' } }),
      prisma.supplier.count(),
      prisma.doctor.count(),
      prisma.customerCreditAccount.count(),
      prisma.journalEntry.count(),
      prisma.$queryRaw<Array<{ migration_name: string; finished_at: Date | null }>>`
        SELECT migration_name, finished_at FROM "_prisma_migrations" ORDER BY finished_at DESC NULLS LAST LIMIT 5
      `.catch(() => []),
      prisma.backupRecord.findMany({ orderBy: { createdAt: 'desc' }, take: 25 }),
    ])

    res.json({
      database: {
        engine: 'PostgreSQL',
        connected: true,
        checkedAt: new Date().toISOString(),
        uptimeSeconds: Math.round(process.uptime()),
      },
      counts: {
        stores,
        products,
        batches,
        orders,
        prescriptions,
        customers,
        suppliers,
        doctors,
        creditAccounts,
        journalEntries,
      },
      recentMigrations: migrations.map((m) => ({
        name: m.migration_name,
        finishedAt: m.finished_at ? m.finished_at.toISOString() : null,
      })),
      history: history.map((h) => ({
        id: h.id,
        filename: h.filename,
        backupType: h.backupType,
        sizeBytes: h.sizeBytes,
        sha256: h.sha256,
        status: h.status,
        tableCount: h.tableCount,
        createdByEmail: h.createdByEmail,
        verifiedAt: h.verifiedAt ? h.verifiedAt.toISOString() : null,
        createdAt: h.createdAt.toISOString(),
      })),
    })
  } catch (error) {
    next(error)
  }
})

erpPhase2Router.post('/backup/pg-dump', async (req, res, next) => {
  try {
    await assertBackupAccess(req, req.body?.storeId ? String(req.body.storeId) : undefined)
    await mkdir(PRIVATE_BACKUP_DIR, { recursive: true })

    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const filename = `hera-full-${stamp}.dump`
    const fullPath = path.join(PRIVATE_BACKUP_DIR, filename)

    const { stdout } = await execFileAsync(
      'docker',
      ['exec', PG_CONTAINER, 'pg_dump', '-U', 'hera', '-Fc', 'hera'],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
    )
    await writeFile(fullPath, stdout)
    const st = await stat(fullPath)
    const sha256 = createHash('sha256').update(stdout).digest('hex')

    const listOut = await runDockerWithStdin(['exec', '-i', PG_CONTAINER, 'pg_restore', '--list'], stdout).catch(() => '')
    const tableCount = String(listOut)
      .split('\n')
      .filter((l) => l.includes('TABLE DATA')).length

    const record = await prisma.backupRecord.create({
      data: {
        filename,
        backupType: 'pg_dump',
        sizeBytes: st.size,
        sha256,
        status: 'completed',
        tableCount,
        storageDir: 'private-backups',
        createdById: req.user!.id,
        createdByEmail: req.user!.email,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'backup.pg_dump_created',
      detail: `Created full PostgreSQL backup ${filename} (${st.size} bytes, ${tableCount} tables)`,
      meta: { backupId: record.id, filename, sizeBytes: st.size, sha256, tableCount },
    }).catch(() => undefined)

    res.status(201).json({
      item: {
        ...record,
        createdAt: record.createdAt.toISOString(),
        verifiedAt: null,
      },
    })
  } catch (error) {
    next(error)
  }
})

erpPhase2Router.post('/backup/:id/verify', async (req, res, next) => {
  try {
    await assertBackupAccess(req, req.body?.storeId ? String(req.body.storeId) : undefined)
    const record = await prisma.backupRecord.findUnique({ where: { id: String(req.params.id) } })
    if (!record) throw new HttpError(404, 'Backup record not found')

    const fullPath = path.join(PRIVATE_BACKUP_DIR, path.basename(record.filename))
    const buf = await readFile(fullPath).catch(() => null)
    if (!buf) throw new HttpError(404, 'Backup file not found in private storage')

    const actualSha = createHash('sha256').update(buf).digest('hex')
    const checksumOk = actualSha === record.sha256
    if (!checksumOk) throw new HttpError(422, 'Backup checksum mismatch — file may be corrupted')

    let tableCount = record.tableCount
    if (record.backupType === 'pg_dump') {
      const listOut = await runDockerWithStdin(['exec', '-i', PG_CONTAINER, 'pg_restore', '--list'], buf)
      tableCount = String(listOut)
        .split('\n')
        .filter((l) => l.includes('TABLE DATA')).length
      if (tableCount === 0) throw new HttpError(422, 'pg_restore --list reported zero table data entries')
    }

    const updated = await prisma.backupRecord.update({
      where: { id: record.id },
      data: { status: 'verified', tableCount, verifiedAt: new Date() },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'backup.verified',
      detail: `Verified integrity of ${record.filename} (${tableCount} tables, SHA-256 OK)`,
      meta: { backupId: record.id, filename: record.filename, tableCount },
    }).catch(() => undefined)

    res.json({
      verified: true,
      checksumOk,
      tableCount,
      item: {
        ...updated,
        createdAt: updated.createdAt.toISOString(),
        verifiedAt: updated.verifiedAt?.toISOString() ?? null,
      },
    })
  } catch (error) {
    next(error)
  }
})

erpPhase2Router.post('/backup/:id/restore-test', async (req, res, next) => {
  try {
    await assertBackupAccess(req, req.body?.storeId ? String(req.body.storeId) : undefined)
    const body = z
      .object({
        confirmIsolatedRestore: z.literal(true, {
          errorMap: () => ({ message: 'Explicit isolated restore confirmation is required' }),
        }),
        targetDatabase: z
          .string()
          .trim()
          .regex(/^hera_restore_qa_[a-z0-9_]{3,40}$/, 'Target DB must match hera_restore_qa_<name>'),
      })
      .parse(req.body)

    const record = await prisma.backupRecord.findUnique({ where: { id: String(req.params.id) } })
    if (!record) throw new HttpError(404, 'Backup record not found')
    if (record.backupType !== 'pg_dump') {
      throw new HttpError(400, 'Isolated restore test is only supported for pg_dump backups')
    }

    const fullPath = path.join(PRIVATE_BACKUP_DIR, path.basename(record.filename))
    const buf = await readFile(fullPath).catch(() => null)
    if (!buf) throw new HttpError(404, 'Backup file missing from private storage')

    const dbName = body.targetDatabase
    try {
      await execFileAsync('docker', ['exec', PG_CONTAINER, 'psql', '-U', 'hera', '-d', 'postgres', '-c', `DROP DATABASE IF EXISTS "${dbName}";`])
      await execFileAsync('docker', ['exec', PG_CONTAINER, 'psql', '-U', 'hera', '-d', 'postgres', '-c', `CREATE DATABASE "${dbName}" OWNER hera;`])
      await runDockerWithStdin(
        ['exec', '-i', PG_CONTAINER, 'pg_restore', '-U', 'hera', '-d', dbName, '--no-owner', '--role=hera'],
        buf,
      )
      const { stdout: countsOut } = await execFileAsync('docker', [
        'exec',
        PG_CONTAINER,
        'psql',
        '-U',
        'hera',
        '-d',
        dbName,
        '-t',
        '-A',
        '-c',
        'SELECT (SELECT count(*) FROM "Store"), (SELECT count(*) FROM "Product"), (SELECT count(*) FROM "Order"), (SELECT count(*) FROM "JournalEntry"), (SELECT count(*) FROM "Doctor");',
      ])
      const [stores, products, orders, journals, doctors] = String(countsOut)
        .trim()
        .split('|')
        .map((n) => Number(n) || 0)

      await writeAudit({
        actorId: req.user!.id,
        action: 'backup.restore_tested',
        detail: `Isolated restore test passed for ${record.filename} into ${dbName} (stores=${stores}, products=${products}, orders=${orders})`,
        meta: { backupId: record.id, dbName, stores, products, orders, journals, doctors },
      }).catch(() => undefined)

      res.json({
        restored: true,
        isolatedDatabase: dbName,
        cleanedUp: true,
        restoredCounts: { stores, products, orders, journals, doctors },
      })
    } finally {
      await execFileAsync('docker', [
        'exec',
        PG_CONTAINER,
        'psql',
        '-U',
        'hera',
        '-d',
        'postgres',
        '-c',
        `DROP DATABASE IF EXISTS "${dbName}";`,
      ]).catch(() => undefined)
    }
  } catch (error) {
    next(zodError(error))
  }
})

erpPhase2Router.post('/backup/export', async (req, res, next) => {
  try {
    await assertBackupAccess(req, req.body?.storeId ? String(req.body.storeId) : undefined)

    const [stores, products, batches, suppliers, doctors, accounts] = await Promise.all([
      prisma.store.findMany({ orderBy: { code: 'asc' } }),
      prisma.product.findMany({ orderBy: { name: 'asc' } }),
      prisma.inventoryBatch.findMany({ orderBy: { createdAt: 'asc' } }),
      prisma.supplier.findMany({ orderBy: { name: 'asc' } }),
      prisma.doctor.findMany({ orderBy: { name: 'asc' } }),
      prisma.account.findMany({ orderBy: { code: 'asc' } }),
    ])

    const payload = {
      exportedAt: new Date().toISOString(),
      exportedBy: req.user!.email,
      format: 'hera-pg-snapshot-v1',
      data: { stores, products, batches, suppliers, doctors, accounts },
    }
    const jsonBuf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8')
    const filename = `hera-json-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
    const sha256 = createHash('sha256').update(jsonBuf).digest('hex')

    await prisma.backupRecord
      .create({
        data: {
          filename,
          backupType: 'json_snapshot',
          sizeBytes: jsonBuf.length,
          sha256,
          status: 'completed',
          tableCount: 6,
          storageDir: 'client-download',
          createdById: req.user!.id,
          createdByEmail: req.user!.email,
        },
      })
      .catch(() => undefined)

    await writeAudit({
      actorId: req.user!.id,
      action: 'backup.exported',
      detail: `Exported PostgreSQL JSON snapshot (${stores.length} stores, ${products.length} products, ${batches.length} batches)`,
      meta: { stores: stores.length, products: products.length, batches: batches.length },
    }).catch(() => undefined)

    res.json(payload)
  } catch (error) {
    next(error)
  }
})

/* =========================== CONTROLLED DRUG REGISTER =========================== */
erpPhase2Router.get('/controlled-register', async (req, res, next) => {
  try {
    const storeId = String(req.query.storeId ?? '').trim()
    const allowed = await resolveAuthorizedStores(req.user!, storeId)
    const storeWhere =
      allowed === null
        ? {}
        : allowed.length === 1
          ? { storeId: allowed[0] }
          : { storeId: { in: allowed } }

    const [orderEntries, manualEntries] = await Promise.all([
      prisma.orderItem.findMany({
        where: {
          product: { rxRequired: true },
          order: { ...storeWhere, status: { not: 'cancelled' } },
        },
        select: {
          id: true,
          quantity: true,
          name: true,
          sku: true,
          product: { select: { genericName: true, batch: true } },
          order: {
            select: {
              number: true,
              status: true,
              customer: { select: { name: true } },
              prescriptionNumber: true,
              createdAt: true,
              store: { select: { id: true, code: true, name: true } },
            },
          },
        },
        orderBy: { order: { createdAt: 'desc' } },
        take: 100,
      }),
      prisma.auditLog.findMany({
        where: { ...storeWhere, action: 'controlled_register_entry' },
        include: {
          actor: { select: { name: true } },
          store: { select: { id: true, code: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
    ])

    const rows = [
      ...manualEntries.map((m) => {
        const meta = (m.meta ?? {}) as Record<string, unknown>
        return {
          id: m.id,
          source: 'register' as const,
          storeId: m.storeId ?? '',
          storeCode: m.store?.code ?? '',
          storeName: m.store?.name ?? '',
          medicineName: String(meta.medicineName ?? ''),
          sku: String(meta.sku ?? ''),
          batchNumber: String(meta.batchNumber ?? ''),
          quantity: Number(meta.quantity ?? 0),
          patientName: String(meta.patientName ?? ''),
          patientIdRef: String(meta.patientIdRef ?? ''),
          prescriberName: String(meta.prescriberName ?? ''),
          prescriptionRef: String(meta.prescriptionRef ?? ''),
          recordedBy: m.actor?.name ?? 'Pharmacist',
          notes: String(meta.notes ?? m.detail ?? ''),
          occurredAt: m.createdAt.toISOString(),
        }
      }),
      ...orderEntries.map((o) => ({
        id: o.id,
        source: 'order' as const,
        storeId: o.order.store.id,
        storeCode: o.order.store.code,
        storeName: o.order.store.name,
        medicineName: o.name,
        sku: o.sku,
        batchNumber: o.product?.batch ?? '',
        quantity: o.quantity,
        patientName: o.order.customer?.name ?? 'Customer',
        patientIdRef: '',
        prescriberName: '',
        prescriptionRef: o.order.prescriptionNumber || o.order.number,
        recordedBy: `Order ${o.order.status}`,
        notes: `Order ${o.order.number}`,
        occurredAt: o.order.createdAt.toISOString(),
      })),
    ].sort((a, b) => b.occurredAt.localeCompare(a.occurredAt))

    res.json({ items: rows })
  } catch (error) {
    next(error)
  }
})

erpPhase2Router.post('/controlled-register', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        productId: z.string().min(1),
        patientName: z.string().trim().min(2).max(120),
        patientIdRef: z.string().trim().max(60).optional().default(''),
        prescriberName: z.string().trim().min(2).max(120),
        prescriptionRef: z.string().trim().min(2).max(80),
        quantity: z.coerce.number().int().min(1).max(1000),
        batchNumber: z.string().trim().max(60).optional().default(''),
        notes: z.string().trim().max(300).optional().default(''),
      })
      .parse(req.body)

    await assertStoreAccess(req.user!, body.storeId)

    const product = await prisma.product.findFirst({
      where: { id: body.productId, storeId: body.storeId },
      select: { id: true, name: true, sku: true, batch: true },
    })
    if (!product) throw new HttpError(404, 'Product not found in selected branch')

    const entry = await prisma.auditLog.create({
      data: {
        actorId: req.user!.id,
        storeId: body.storeId,
        action: 'controlled_register_entry',
        detail: `${product.name} (${product.sku}) × ${body.quantity} · Rx ${body.prescriptionRef} · Patient ${body.patientName}`,
        meta: {
          productId: product.id,
          medicineName: product.name,
          sku: product.sku,
          batchNumber: body.batchNumber || product.batch,
          quantity: body.quantity,
          patientName: body.patientName,
          patientIdRef: body.patientIdRef,
          prescriberName: body.prescriberName,
          prescriptionRef: body.prescriptionRef,
          notes: body.notes,
        },
      },
    })

    res.status(201).json({ id: entry.id, ok: true })
  } catch (error) {
    next(zodError(error))
  }
})


