import path from 'node:path'
import fs from 'node:fs'
import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { assertCanVerifyMedicines, writeAudit } from '../services/permissions.js'
import { decidePendingMedicine } from '../services/pendingMedicineService.js'
import {
  approvePendingAsMedicine,
  getScannerOverview,
  listPendingMedicines,
  listUncertainScans,
  markPendingNeedsInformation,
  resolveUncertainDuplicate,
  searchCanonicalMedicines,
  updatePendingMedicineFields,
} from '../services/scannerAdminService.js'

export const pendingMedicinesRouter = Router()
pendingMedicinesRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

pendingMedicinesRouter.get('/overview', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    res.json(await getScannerOverview())
  } catch (error) {
    next(error)
  }
})

pendingMedicinesRouter.get('/medicines', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const q = String(req.query.q || '').trim() || undefined
    const limit = Number(req.query.limit || 25)
    const items = await searchCanonicalMedicines(q, limit)
    res.json({ items })
  } catch (error) {
    next(error)
  }
})

pendingMedicinesRouter.get('/uncertain-scans', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const page = Number(req.query.page || 1)
    const limit = Number(req.query.limit || 20)
    const q = String(req.query.q || '').trim() || undefined
    const status = String(req.query.status || '').trim() || undefined
    res.json(await listUncertainScans({ page, limit, q, status }))
  } catch (error) {
    next(error)
  }
})

pendingMedicinesRouter.get('/', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const result = await listPendingMedicines({
      page: Number(req.query.page || 1),
      limit: Number(req.query.limit || 20),
      status: String(req.query.status || '').trim() || undefined,
      q: String(req.query.q || '').trim() || undefined,
      from: String(req.query.from || '').trim() || undefined,
      to: String(req.query.to || '').trim() || undefined,
      duplicatesOnly: String(req.query.duplicatesOnly || '') === '1',
    })
    res.json(result)
  } catch (error) {
    next(error)
  }
})

pendingMedicinesRouter.get('/:id/image', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const item = await prisma.pendingMedicine.findUnique({
      where: { id: String(req.params.id) },
      select: { imageUrl: true },
    })
    if (!item || !item.imageUrl) {
      throw new HttpError(404, 'Scan image not found')
    }
    const safeName = path.basename(item.imageUrl)
    const dir = path.resolve(process.cwd(), 'uploads', 'scan-pending')
    const filePath = path.resolve(dir, safeName)
    if (!filePath.startsWith(dir + path.sep) || !fs.existsSync(filePath)) {
      throw new HttpError(404, 'Scan image file not found')
    }
    res.sendFile(filePath)
  } catch (error) {
    next(error)
  }
})

pendingMedicinesRouter.get('/:id', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const item = await prisma.pendingMedicine.findUnique({
      where: { id: String(req.params.id) },
      include: {
        linkedMedicine: true,
        uncertainDuplicateOf: true,
        uncertainDuplicates: true,
        reviewer: { select: { id: true, name: true, email: true } },
        createdByCustomer: { select: { id: true, name: true, email: true } },
        scanHistory: { orderBy: { createdAt: 'desc' }, take: 10 },
      },
    })
    if (!item) throw new HttpError(404, 'Pending medicine not found')
    res.json({ item })
  } catch (error) {
    next(error)
  }
})

pendingMedicinesRouter.patch('/:id', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const body = z
      .object({
        nameHint: z.string().trim().max(200).optional(),
        brandHint: z.string().trim().max(120).optional(),
        genericHint: z.string().trim().max(200).optional(),
        strengthHint: z.string().trim().max(80).optional(),
        formHint: z.string().trim().max(80).optional(),
        manufacturerHint: z.string().trim().max(120).optional(),
        packSizeHint: z.string().trim().max(80).optional(),
        barcode: z.string().trim().max(64).nullable().optional(),
        reviewNotes: z.string().trim().max(1000).optional(),
      })
      .parse(req.body)
    const item = await updatePendingMedicineFields({
      id: String(req.params.id),
      reviewerId: req.user!.id,
      patch: body,
    })
    res.json({ item })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check fields') : error)
  }
})

pendingMedicinesRouter.post('/:id/decision', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const body = z
      .object({
        action: z.enum([
          'approve',
          'reject',
          'link',
          'needs_information',
          'confirm_duplicate',
          'mark_separate',
          'request_information',
        ]),
        notes: z.string().trim().max(1000).optional(),
        medicineId: z.string().trim().min(1).optional(),
      })
      .parse(req.body)

    if (body.action === 'approve') {
      const result = await approvePendingAsMedicine({
        id: String(req.params.id),
        reviewerId: req.user!.id,
        notes: body.notes,
      })
      return res.json({
        item: result.pending,
        medicineId: result.medicineId,
        sellableCreated: false,
        note: 'Medicine identity approved. Register a Product separately before ordering is possible.',
      })
    }

    if (body.action === 'needs_information' || body.action === 'request_information') {
      const item = await markPendingNeedsInformation({
        id: String(req.params.id),
        reviewerId: req.user!.id,
        notes: body.notes || '',
      })
      return res.json({ item })
    }

    if (body.action === 'confirm_duplicate' || body.action === 'mark_separate') {
      const item = await resolveUncertainDuplicate({
        id: String(req.params.id),
        reviewerId: req.user!.id,
        action: body.action,
        medicineId: body.medicineId,
        notes: body.notes,
      })
      return res.json({ item })
    }

    if ((body.action === 'reject' || body.action === 'link') && body.action === 'reject' && !body.notes?.trim()) {
      throw new HttpError(400, 'Add a rejection reason')
    }

    try {
      const updated = await decidePendingMedicine({
        id: String(req.params.id),
        action: body.action === 'reject' ? 'reject' : 'link',
        reviewerId: req.user!.id,
        notes: body.notes,
        medicineId: body.medicineId,
      })
      if (!updated) throw new HttpError(404, 'Pending medicine not found')
      if (body.action === 'reject' && updated.createdByCustomerId) {
        const { notifyCustomer } = await import('../services/notifications.js')
        await notifyCustomer({
          customerId: updated.createdByCustomerId,
          type: 'scanner_medicine_rejected',
          title: 'Medicine review update',
          body: 'A scanned medicine was not verified. Talk to a pharmacist if you need help.',
          data: { pendingMedicineId: updated.id },
        })
      }
      res.json({
        item: updated,
        note:
          body.action === 'link'
            ? 'Linked to existing medicine identity. No sellable product was created.'
            : undefined,
      })
    } catch (error) {
      if (error instanceof Error && error.message === 'medicineId_required') {
        throw new HttpError(400, 'medicineId is required to link a pending medicine')
      }
      if (error instanceof Error && error.message === 'medicine_not_found') {
        throw new HttpError(404, 'Medicine identity not found')
      }
      throw error
    }
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check decision') : error)
  }
})

/** Explicit sellable product registration after medicine approval — uses Product create semantics. */
pendingMedicinesRouter.post('/:id/register-product', async (req, res, next) => {
  try {
    await assertCanVerifyMedicines(req.user!.id, req.user!.role)
    const pending = await prisma.pendingMedicine.findUnique({ where: { id: String(req.params.id) } })
    if (!pending) throw new HttpError(404, 'Pending medicine not found')
    if (pending.status !== 'approved' && pending.status !== 'linked') {
      throw new HttpError(400, 'Approve or link the medicine identity before registering a sellable product')
    }
    if (!pending.linkedMedicineId) {
      throw new HttpError(400, 'Pending record has no linked medicine identity yet')
    }

    const body = z
      .object({
        storeId: z.string().min(1),
        name: z.string().trim().min(1).max(120).optional(),
        brand: z.string().trim().max(80).optional(),
        genericName: z.string().trim().max(120).optional(),
        strength: z.string().trim().max(40).optional(),
        unitLabel: z.string().trim().max(80).optional(),
        barcode: z.string().trim().max(64).optional().nullable(),
        sku: z.string().trim().max(40).optional(),
        price: z.number().min(0),
        stock: z.number().int().min(0),
        category: z.string().trim().max(80).optional(),
        rxRequired: z.boolean().optional(),
        batch: z.string().max(40).optional(),
        expiry: z.string().max(20).optional(),
      })
      .parse(req.body)

    // Delegate field assembly; actual create goes through admin product route semantics inline.
    const { assertStoreAccess } = await import('../services/permissions.js')
    const { assertBarcodeAvailable, ensureCategory, ensureCompany, normalizeBarcode } = await import(
      '../services/masterData.js'
    )
    const { money: _money } = await import('../services/money.js')
    void _money
    await assertStoreAccess(req.user!, body.storeId)

    const medicine = await prisma.medicine.findUnique({ where: { id: pending.linkedMedicineId } })
    if (!medicine) throw new HttpError(404, 'Linked medicine not found')

    const name = body.name?.trim() || pending.nameHint || medicine.canonicalName
    const brand = body.brand?.trim() || pending.brandHint || medicine.brand || 'hera.'
    const genericName = body.genericName?.trim() || pending.genericHint || medicine.genericName
    const strength = body.strength?.trim() || pending.strengthHint || medicine.strength
    const unitLabel = body.unitLabel?.trim() || pending.packSizeHint || '1 unit'
    const barcode = await normalizeBarcode(body.barcode ?? pending.barcode)
    await assertBarcodeAvailable({ storeId: body.storeId, barcode })
    const category = await ensureCategory(body.category || 'Medicines')
    const company = await ensureCompany(brand)

    const sku =
      body.sku?.trim() ||
      `HER-${name.replace(/[^a-zA-Z0-9]/g, '').slice(0, 3).toUpperCase().padEnd(3, 'X')}-${Date.now().toString(36).slice(-4).toUpperCase()}`

    const created = await prisma.$transaction(async (tx) => {
      const product = await tx.product.create({
        data: {
          storeId: body.storeId,
          sku,
          barcode,
          name,
          brand,
          genericName,
          strength,
          category: category?.name || 'Medicines',
          categoryId: category?.id ?? null,
          companyId: company?.id ?? null,
          medicineId: medicine.id,
          price: body.price,
          unitLabel,
          stock: body.stock,
          rxRequired: body.rxRequired ?? false,
          batch: body.batch ?? 'NEW-26',
          expiry: body.expiry ?? '12/27',
          onlineSale: true,
          published: true,
          description: 'Registered from approved scanner medicine identity.',
        },
      })
      if (body.stock > 0) {
        await tx.inventoryBatch.create({
          data: {
            productId: product.id,
            storeId: body.storeId,
            batchNumber: body.batch?.trim() || `NEW-${Date.now().toString(36).toUpperCase()}`,
            quantity: body.stock,
            expiry: body.expiry ?? '12/27',
          },
        })
      }
      return product
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: body.storeId,
      action: 'pending_medicine.register_product',
      detail: `Registered sellable product ${created.id} from pending ${pending.id}`,
      meta: { productId: created.id, medicineId: medicine.id, pendingMedicineId: pending.id },
    })

    res.status(201).json({
      productId: created.id,
      medicineId: medicine.id,
      note: 'Sellable product registered explicitly after medicine approval.',
    })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check product fields') : error)
  }
})
