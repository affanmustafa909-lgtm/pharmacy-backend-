import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { notifyCustomer } from '../services/notifications.js'
import { assertStoreAccess, canReviewPrescriptions } from '../services/permissions.js'

export const prescriptionQuoteRouter = Router()
prescriptionQuoteRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

const quoteSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().min(1, 'Choose a medicine from the store catalog'),
        quantity: z.number().int().positive('Quantity must be at least 1'),
        /** Set when this medicine replaces the one written on the prescription. */
        substituteFor: z.string().trim().max(120).default(''),
        note: z.string().trim().max(160).default(''),
      }),
    )
    .min(1, 'Add at least one medicine to the quote'),
  note: z.string().trim().max(500).default(''),
})

/**
 * Builds a price quote from the store catalog and sends it to the customer.
 * Prices always come from the catalog, never from the request.
 */
prescriptionQuoteRouter.post('/:number/quote', async (req, res, next) => {
  try {
    const body = quoteSchema.parse(req.body)
    const prescription = await prisma.prescription.findUnique({ where: { number: String(req.params.number) } })
    if (!prescription) throw new HttpError(404, 'Prescription not found')
    const access = await assertStoreAccess(req.user!, prescription.storeId, {
      roles: ['OWNER', 'STORE_MANAGER', 'PHARMACIST'],
    })
    if (!canReviewPrescriptions(access.deskRole) && req.user!.role !== 'ADMIN') {
      throw new HttpError(403, 'Your role cannot send quotes')
    }
    if (prescription.status === 'rejected' || prescription.status === 'dispensed') {
      throw new HttpError(400, 'This prescription is already closed')
    }
    if (prescription.quoteStatus === 'accepted') {
      throw new HttpError(409, 'The customer already accepted this quote')
    }

    const products = await prisma.product.findMany({
      where: { id: { in: body.items.map((item) => item.productId) }, storeId: prescription.storeId },
    })
    const byId = new Map(products.map((product) => [product.id, product]))
    let totalCents = 0
    const items = body.items.map((item) => {
      const product = byId.get(item.productId)
      if (!product) throw new HttpError(400, 'Every quoted medicine must belong to this store catalog')
      if (product.stock < item.quantity) throw new HttpError(400, `${product.name} does not have enough stock`)
      const unitCents = Math.round(Number(product.price) * 100)
      totalCents += unitCents * item.quantity
      return {
        productId: product.id,
        sku: product.sku,
        name: product.name,
        strength: product.strength,
        quantity: item.quantity,
        unitPrice: unitCents / 100,
        lineTotal: (unitCents * item.quantity) / 100,
        substituteFor: item.substituteFor,
        note: item.note,
      }
    })

    const updated = await prisma.prescription.update({
      where: { number: prescription.number },
      data: {
        quoteItems: items,
        quoteTotal: totalCents / 100,
        quoteStatus: 'sent',
        quoteNote: body.note,
        quoteSentAt: new Date(),
        quoteRespondedAt: null,
        status: 'approved',
        reviewerId: req.user!.id,
        reviewedAt: new Date(),
        verifiedItems: items.map((item) => ({
          productId: item.productId,
          sku: item.sku,
          name: item.name,
          strength: item.strength,
          approvedQty: item.quantity,
        })),
      },
    })

    await notifyCustomer({
      customerId: prescription.customerId,
      type: 'prescription_quote',
      title: 'Your prescription quote is ready',
      body: `${prescription.number}: total $${(totalCents / 100).toFixed(2)}. Open the app to accept or reject it.`,
      data: { prescriptionNumber: prescription.number, kind: 'quote' },
    }).catch(() => undefined)

    res.status(201).json({ number: updated.number, quoteTotal: totalCents / 100, quoteStatus: updated.quoteStatus })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the quote') : error)
  }
})
