import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { isExpired } from '../lib/expiry.js'
import { dec, money } from '../services/money.js'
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
    next(error)
  }
})

posRouter.post('/orders', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        channel: z.enum(['POS', 'Speedy']).default('POS'),
        paymentLabel: z.string().trim().min(1).max(80).default('Cash'),
        customerName: z.string().trim().max(120).optional(),
        customerPhone: z.string().trim().max(40).optional(),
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

    const order = await prisma.$transaction(async (tx) => {
      for (const line of lines) {
        const updated = await tx.product.updateMany({
          where: { id: line.product.id, stock: { gte: line.quantity } },
          data: { stock: { decrement: line.quantity } },
        })
        if (updated.count !== 1) throw new HttpError(409, `${line.product.name} just sold out`)
        await tx.stockMovement.create({
          data: {
            productId: line.product.id,
            storeId: body.storeId,
            quantity: -line.quantity,
            reason: 'order_fulfillment',
            note: `${body.channel} sale`,
            userId: req.user!.id,
          },
        })
        const batches = await tx.inventoryBatch.findMany({
          where: { productId: line.product.id },
          orderBy: { expiry: 'asc' },
        })
        let remaining = line.quantity
        for (const batch of batches) {
          if (remaining <= 0) break
          if (isExpired(batch.expiry) || batch.quantity <= 0) continue
          const take = Math.min(batch.quantity, remaining)
          await tx.inventoryBatch.update({
            where: { id: batch.id },
            data: { quantity: { decrement: take } },
          })
          remaining -= take
        }
      }

      const count = await tx.order.count()
      const number = `POS-${10480 + count + 1}`
      const created = await tx.order.create({
        data: {
          number,
          customerId: walkIn.id,
          storeId: body.storeId,
          status: 'delivered',
          paymentStatus: 'paid',
          channel: body.channel,
          deliveryType: 'pickup',
          paymentLabel: body.paymentLabel,
          addressLine: 'In-store',
          recipientName: body.customerName || 'Walk-in Customer',
          recipientPhone: body.customerPhone || '',
          productSubtotal: dec(productSubtotal),
          deliveryCharge: dec(0),
          serviceCharge: dec(0),
          bfpCharge: dec(0),
          discount: dec(0),
          total: dec(productSubtotal),
          items: {
            create: lines.map((line) => ({
              productId: line.product.id,
              name: line.product.name,
              sku: line.product.sku,
              unitPrice: dec(line.unitPrice),
              quantity: line.quantity,
              lineTotal: dec(line.lineTotal),
            })),
          },
          activities: {
            create: [
              {
                label: `${body.channel} sale completed`,
                detail: `${lines.length} line(s) · ${body.paymentLabel}`,
                actor: req.user!.name,
              },
            ],
          },
        },
        include: { items: true, store: true },
      })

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
    })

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
    next(error)
  }
})
