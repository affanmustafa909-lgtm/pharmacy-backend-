import { Prisma } from '@prisma/client'
import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { isExpired } from '../lib/expiry.js'
import { dec, money } from '../services/money.js'
import { dec2, postCogsJournal, postPosSaleJournal } from '../services/accounting.js'
import { assertStoreAccess, canManageOrders, writeAudit } from '../services/permissions.js'
import { sellableStock } from '../services/inventory.js'
import { lookupProductByCode } from '../services/masterData.js'

export const posRouter = Router()
posRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

async function ensureWalkInCustomer() {
  const email = 'walkin@hera.care'
  const existing = await prisma.user.findFirst({ where: { email, role: 'CUSTOMER' } })
  if (existing) return existing
  return prisma.user.create({
    data: {
      email,
      name: 'Walk-in Customer',
      role: 'CUSTOMER',
      // Not used for login — POS walk-in placeholder account only.
      passwordHash: 'pos-walkin-disabled',
    },
  })
}

posRouter.get('/lookup', async (req, res, next) => {
  try {
    const code = String(req.query.code ?? '').trim()
    const storeId = String(req.query.storeId ?? '').trim()
    if (!storeId) throw new HttpError(400, 'Select a pharmacy first')
    await assertStoreAccess(req.user!, storeId)
    const product = await lookupProductByCode({ code, storeId })
    if (!product) throw new HttpError(404, 'No medicine matched this barcode or SKU at this pharmacy')
    const stock = await sellableStock(product.id)
    res.json({
      product: {
        id: product.id,
        storeId: product.storeId,
        name: product.name,
        sku: product.sku,
        barcode: product.barcode || '',
        brand: product.brand,
        category: product.category,
        price: money(product.price),
        unitLabel: product.unitLabel,
        stock,
        inStock: stock > 0 && !isExpired(product.expiry),
        rxRequired: product.rxRequired,
        expiry: product.expiry,
      },
    })
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, error.issues[0]?.message || 'Check POS order details')
        : error,
    )
  }
})

posRouter.post('/orders', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        channel: z.enum(['POS', 'Speedy']).default('POS'),
        paymentLabel: z.string().trim().min(1).max(80).default('Cash'),
        creditAccountId: z.string().min(1).optional(),
        requestId: z.string().trim().min(6).max(80).optional(),
        customerName: z.string().trim().max(120).optional(),
        customerPhone: z.string().trim().max(40).optional(),
        gstRate: z.number().min(0).max(35).optional(),
        items: z
          .array(
            z.object({
              productId: z.string().min(1),
              quantity: z.number().int().positive().max(999),
            }),
          )
          .min(1),
      })
      .parse(req.body)

    const access = await assertStoreAccess(req.user!, body.storeId, {
      roles: ['OWNER', 'STORE_MANAGER', 'PHARMACIST', 'ORDER_STAFF'],
    })
    if (req.user!.role !== 'ADMIN' && !canManageOrders(access.deskRole) && access.deskRole !== 'PHARMACIST') {
      throw new HttpError(403, 'You do not have permission to create POS orders')
    }

    const walkIn = await ensureWalkInCustomer()
    const productIds = body.items.map((item) => item.productId)
    const products = await prisma.product.findMany({
      where: { id: { in: productIds }, storeId: body.storeId },
    })
    if (products.length !== productIds.length) {
      throw new HttpError(400, 'One or more medicines are not in this pharmacy inventory')
    }

    const lines = body.items.map((item) => {
      const product = products.find((row) => row.id === item.productId)!
      if (isExpired(product.expiry)) {
        throw new HttpError(400, `${product.name} is expired and cannot be sold`)
      }
      if (product.stock < item.quantity) {
        throw new HttpError(409, `${product.name} only has ${product.stock} in stock`)
      }
      const unitPrice = money(product.price)
      return {
        product,
        quantity: item.quantity,
        unitPrice,
        lineTotal: unitPrice * item.quantity,
      }
    })
    const productSubtotal = lines.reduce((sum, line) => sum + line.lineTotal, 0)
    const isCreditSale = body.paymentLabel === 'Credit / Khata' || Boolean(body.creditAccountId)
    if (isCreditSale && !body.creditAccountId) {
      throw new HttpError(400, 'Select a customer Khata account for Credit / Khata sales')
    }

    if (body.requestId) {
      const existingEntry = await prisma.creditLedgerEntry.findUnique({
        where: { requestId: `pos:${body.requestId}` },
      })
      if (existingEntry?.orderId) {
        const prevOrder = await prisma.order.findUnique({
          where: { id: existingEntry.orderId },
          include: { items: true, store: true },
        })
        if (prevOrder) {
          res.json({
            order: {
              id: prevOrder.id,
              number: prevOrder.number,
              channel: prevOrder.channel,
              total: money(prevOrder.total),
              paymentLabel: prevOrder.paymentLabel,
              paymentStatus: prevOrder.paymentStatus,
              storeName: prevOrder.store.name,
              items: prevOrder.items.map((item) => ({
                name: item.name,
                sku: item.sku,
                quantity: item.quantity,
                unitPrice: money(item.unitPrice),
                lineTotal: money(item.lineTotal),
              })),
            },
            repeated: true,
          })
          return
        }
      }
    }

    const order = await prisma.$transaction(
      async (tx) => {
        const totalDec = dec(productSubtotal)
        let creditAccount: Awaited<ReturnType<typeof tx.customerCreditAccount.findUnique>> = null
        let nextCreditBalance = new Prisma.Decimal(0)

        if (isCreditSale) {
          creditAccount = await tx.customerCreditAccount.findUnique({
            where: { id: body.creditAccountId! },
          })
          if (!creditAccount || creditAccount.storeId !== body.storeId) {
            throw new HttpError(404, 'Khata account not found for this pharmacy branch')
          }
          if (creditAccount.status !== 'active') {
            throw new HttpError(403, 'This Khata account is suspended and cannot make credit purchases')
          }
          nextCreditBalance = creditAccount.currentBalance.plus(totalDec).toDecimalPlaces(2)
          if (nextCreditBalance.gt(creditAccount.creditLimit)) {
            const avail = Prisma.Decimal.max(
              new Prisma.Decimal(0),
              creditAccount.creditLimit.minus(creditAccount.currentBalance),
            )
            throw new HttpError(
              409,
              `Sale (${totalDec.toFixed(2)}) exceeds available credit (${avail.toFixed(2)})`,
            )
          }
        }

        const costByProductId = new Map<string, { unitCost: number; totalCost: number }>()
        let totalOrderCogs = new Prisma.Decimal(0)

        for (const line of lines) {
          const updated = await tx.product.updateMany({
            where: { id: line.product.id, stock: { gte: line.quantity } },
            data: { stock: { decrement: line.quantity } },
          })
          if (updated.count !== 1) throw new HttpError(409, `${line.product.name} just sold out`)
          const batches = await tx.inventoryBatch.findMany({
            where: { productId: line.product.id },
            orderBy: { expiry: 'asc' },
          })
          let remaining = line.quantity
          let lineCostDec = new Prisma.Decimal(0)
          const fallbackCost = line.product.costPrice != null ? Math.max(0, Number(line.product.costPrice)) : 0
          for (const batch of batches) {
            if (remaining <= 0) break
            if (isExpired(batch.expiry) || batch.quantity <= 0) continue
            const take = Math.min(batch.quantity, remaining)
            const bCost = batch.unitCost != null ? Math.max(0, Number(batch.unitCost)) : fallbackCost
            lineCostDec = lineCostDec.plus(dec2(take * bCost))
            await tx.inventoryBatch.update({
              where: { id: batch.id },
              data: { quantity: { decrement: take } },
            })
            remaining -= take
          }
          if (remaining > 0 && fallbackCost > 0) {
            lineCostDec = lineCostDec.plus(dec2(remaining * fallbackCost))
          }
          const avgUnitCost = line.quantity > 0 ? Number(lineCostDec.div(line.quantity).toFixed(2)) : 0
          costByProductId.set(line.product.id, { unitCost: avgUnitCost, totalCost: Number(lineCostDec.toFixed(2)) })
          totalOrderCogs = totalOrderCogs.plus(lineCostDec)

          await tx.stockMovement.create({
            data: {
              productId: line.product.id,
              storeId: body.storeId,
              quantity: -line.quantity,
              reason: 'order_fulfillment',
              note: `${body.channel} sale`,
              unitCost: dec2(avgUnitCost),
              userId: req.user!.id,
            },
          })
        }

        const count = await tx.order.count()
        const number = `POS-${10480 + count + 1}`
        const created = await tx.order.create({
          data: {
            number,
            customerId: creditAccount?.customerId ?? walkIn.id,
            storeId: body.storeId,
            status: 'delivered',
            paymentStatus: isCreditSale ? 'unpaid' : 'paid',
            channel: body.channel,
            deliveryType: 'pickup',
            paymentLabel: isCreditSale ? 'Credit / Khata' : body.paymentLabel,
            addressLine: 'In-store',
            recipientName: creditAccount?.customerName || body.customerName || 'Walk-in Customer',
            recipientPhone: creditAccount?.phone || body.customerPhone || '',
            productSubtotal: totalDec,
            deliveryCharge: dec(0),
            serviceCharge: dec(0),
            bfpCharge: dec(0),
            discount: dec(0),
            taxRate: body.gstRate && body.gstRate > 0 ? dec2(body.gstRate) : null,
            taxAmount:
              body.gstRate && body.gstRate > 0
                ? dec2(Number(totalDec) - Number(totalDec) / (1 + body.gstRate / 100))
                : null,
            total: totalDec,
            items: {
              create: lines.map((line) => {
                const c = costByProductId.get(line.product.id) ?? { unitCost: 0, totalCost: 0 }
                return {
                  productId: line.product.id,
                  name: line.product.name,
                  sku: line.product.sku,
                  unitPrice: dec(line.unitPrice),
                  unitCost: dec2(c.unitCost),
                  totalCost: dec2(c.totalCost),
                  quantity: line.quantity,
                  lineTotal: dec(line.lineTotal),
                }
              }),
            },
            activities: {
              create: [
                {
                  label: `${body.channel} sale completed`,
                  detail: `${lines.length} line(s) · ${isCreditSale ? 'Credit / Khata' : body.paymentLabel}`,
                  actor: req.user!.name,
                },
              ],
            },
          },
          include: { items: true, store: true },
        })

        if (isCreditSale && creditAccount) {
          const now = new Date()
          const dueDate =
            creditAccount.dueDays && creditAccount.dueDays > 0
              ? new Date(now.getTime() + creditAccount.dueDays * 86_400_000)
              : null
          await tx.creditLedgerEntry.create({
            data: {
              accountId: creditAccount.id,
              storeId: body.storeId,
              entryType: 'credit_sale',
              debit: totalDec,
              credit: dec(0),
              balanceAfter: nextCreditBalance,
              paymentMethod: 'Credit / Khata',
              orderId: created.id,
              orderNumber: created.number,
              notes: `POS credit sale (${lines.length} item(s))`,
              requestId: body.requestId ? `pos:${body.requestId}` : undefined,
              dueDate,
              createdById: req.user!.id,
              occurredAt: now,
            },
          })
          await tx.customerCreditAccount.update({
            where: { id: creditAccount.id },
            data: {
              currentBalance: nextCreditBalance,
              lastTransactionAt: now,
            },
          })
        }

        await postPosSaleJournal(tx, {
          storeId: body.storeId,
          orderId: created.id,
          orderNumber: created.number,
          total: totalDec,
          taxAmount: created.taxAmount ?? undefined,
          paymentLabel: isCreditSale ? 'Credit / Khata' : body.paymentLabel,
          isCreditSale,
          userId: req.user!.id,
        })

        if (totalOrderCogs.gt(0)) {
          await postCogsJournal(tx, {
            storeId: body.storeId,
            orderId: created.id,
            orderNumber: created.number,
            totalCost: totalOrderCogs,
            userId: req.user!.id,
          })
        }

        await tx.notice.create({
          data: {
            title: `${body.channel} order saved`,
            body: `${created.number} · ${created.store.name} · ${money(created.total).toFixed(2)} · ${lines.map((l) => `${l.product.name}×${l.quantity}`).join(', ')}`,
            at: 'Just now',
            page: 'orders',
            storeId: body.storeId,
            kind: body.channel === 'Speedy' ? 'speedy_order' : 'pos_order',
          },
        })

        return created
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    )

    await writeAudit({
      actorId: req.user!.id,
      storeId: body.storeId,
      action: 'pos.order',
      detail: `Created ${order.number} via ${body.channel}`,
      meta: { total: money(order.total), items: body.items.length },
    }).catch(() => undefined)

    res.status(201).json({
      order: {
        id: order.id,
        number: order.number,
        channel: order.channel,
        total: money(order.total),
        paymentLabel: order.paymentLabel,
        paymentStatus: order.paymentStatus,
        storeName: order.store.name,
        items: order.items.map((item) => ({
          name: item.name,
          sku: item.sku,
          quantity: item.quantity,
          unitPrice: money(item.unitPrice),
          lineTotal: money(item.lineTotal),
        })),
      },
    })
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, error.issues[0]?.message || 'Check POS order details')
        : error,
    )
  }
})
