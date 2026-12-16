import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import {
  buildSafetyBundle,
  checkCustomerAllergies,
  checkDrugInteractions,
  getMedicineMonograph,
} from '../services/medicineSafety.js'
import { writeAudit } from '../services/permissions.js'

export const customerSafetyRouter = Router()
customerSafetyRouter.use(requireAuth, requireRole('CUSTOMER'))

customerSafetyRouter.get('/allergies', async (req, res, next) => {
  try {
    const items = await prisma.customerAllergy.findMany({
      where: { customerId: req.user!.id },
      include: { medicine: true },
      orderBy: { createdAt: 'desc' },
    })
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { allergies: true },
    })
    res.json({ items, legacyFreeText: user?.allergies || '' })
  } catch (error) {
    next(error)
  }
})

customerSafetyRouter.post('/allergies', async (req, res, next) => {
  try {
    const body = z
      .object({
        enteredName: z.string().trim().min(1).max(120),
        genericName: z.string().trim().max(120).optional(),
        reaction: z.string().trim().max(500).optional(),
        medicineId: z.string().trim().min(1).optional(),
      })
      .parse(req.body)

    let matchStatus: 'matched' | 'manual' | 'uncertain' = 'manual'
    let genericName = body.genericName || ''
    if (body.medicineId) {
      const medicine = await prisma.medicine.findUnique({ where: { id: body.medicineId } })
      if (!medicine) throw new HttpError(404, 'Medicine not found')
      matchStatus = 'matched'
      genericName = genericName || medicine.genericName
    } else if (!genericName) {
      matchStatus = 'uncertain'
    }

    const item = await prisma.customerAllergy.create({
      data: {
        customerId: req.user!.id,
        enteredName: body.enteredName,
        genericName,
        reaction: body.reaction || '',
        medicineId: body.medicineId || null,
        matchStatus,
      },
    })
    await writeAudit({
      actorId: req.user!.id,
      action: 'customer_allergy.create',
      detail: `Allergy saved: ${item.enteredName}`,
      meta: { allergyId: item.id, matchStatus },
    })
    res.status(201).json({ item })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check allergy') : error)
  }
})

customerSafetyRouter.patch('/allergies/:id', async (req, res, next) => {
  try {
    const existing = await prisma.customerAllergy.findFirst({
      where: { id: String(req.params.id), customerId: req.user!.id },
    })
    if (!existing) throw new HttpError(404, 'Allergy not found')
    const body = z
      .object({
        enteredName: z.string().trim().min(1).max(120).optional(),
        genericName: z.string().trim().max(120).optional(),
        reaction: z.string().trim().max(500).optional(),
        medicineId: z.string().trim().min(1).nullable().optional(),
      })
      .parse(req.body)
    const item = await prisma.customerAllergy.update({
      where: { id: existing.id },
      data: {
        ...(body.enteredName !== undefined ? { enteredName: body.enteredName } : {}),
        ...(body.genericName !== undefined ? { genericName: body.genericName } : {}),
        ...(body.reaction !== undefined ? { reaction: body.reaction } : {}),
        ...(body.medicineId !== undefined
          ? {
              medicineId: body.medicineId,
              matchStatus: body.medicineId ? 'matched' : 'manual',
            }
          : {}),
      },
    })
    await writeAudit({
      actorId: req.user!.id,
      action: 'customer_allergy.update',
      detail: `Allergy updated: ${item.id}`,
      meta: { allergyId: item.id },
    })
    res.json({ item })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check allergy') : error)
  }
})

customerSafetyRouter.delete('/allergies/:id', async (req, res, next) => {
  try {
    const existing = await prisma.customerAllergy.findFirst({
      where: { id: String(req.params.id), customerId: req.user!.id },
    })
    if (!existing) throw new HttpError(404, 'Allergy not found')
    await prisma.customerAllergy.delete({ where: { id: existing.id } })
    await writeAudit({
      actorId: req.user!.id,
      action: 'customer_allergy.delete',
      detail: `Allergy removed: ${existing.id}`,
      meta: { allergyId: existing.id },
    })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

customerSafetyRouter.get('/medications', async (req, res, next) => {
  try {
    const items = await prisma.customerMedication.findMany({
      where: { customerId: req.user!.id, active: true },
      include: { medicine: true },
      orderBy: { createdAt: 'desc' },
    })
    res.json({ items })
  } catch (error) {
    next(error)
  }
})

customerSafetyRouter.post('/medications', async (req, res, next) => {
  try {
    const body = z
      .object({
        enteredName: z.string().trim().min(1).max(120),
        genericName: z.string().trim().max(120).optional(),
        medicineId: z.string().trim().min(1).optional(),
        productId: z.string().trim().min(1).optional(),
      })
      .parse(req.body)
    let matchStatus: 'matched' | 'manual' | 'uncertain' = 'manual'
    let genericName = body.genericName || ''
    if (body.medicineId) {
      const medicine = await prisma.medicine.findUnique({ where: { id: body.medicineId } })
      if (!medicine) throw new HttpError(404, 'Medicine not found')
      matchStatus = 'matched'
      genericName = genericName || medicine.genericName
    } else if (!genericName) {
      matchStatus = 'uncertain'
    }
    const item = await prisma.customerMedication.create({
      data: {
        customerId: req.user!.id,
        enteredName: body.enteredName,
        genericName,
        medicineId: body.medicineId || null,
        productId: body.productId || null,
        matchStatus,
      },
    })
    res.status(201).json({ item })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check medication') : error)
  }
})

customerSafetyRouter.delete('/medications/:id', async (req, res, next) => {
  try {
    const existing = await prisma.customerMedication.findFirst({
      where: { id: String(req.params.id), customerId: req.user!.id },
    })
    if (!existing) throw new HttpError(404, 'Medication not found')
    await prisma.customerMedication.update({
      where: { id: existing.id },
      data: { active: false },
    })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

customerSafetyRouter.post('/check', async (req, res, next) => {
  try {
    const body = z
      .object({
        medicineId: z.string().trim().min(1).optional(),
        productId: z.string().trim().min(1).optional(),
        genericName: z.string().trim().max(120).optional(),
        activeIngredients: z.string().trim().max(300).optional(),
        name: z.string().trim().max(120).optional(),
        brand: z.string().trim().max(120).optional(),
        medicationIds: z.array(z.string().trim().min(1)).max(20).optional(),
      })
      .parse(req.body)

    let medicineId = body.medicineId
    let genericName = body.genericName
    let name = body.name
    let brand = body.brand
    let activeIngredients = body.activeIngredients

    if (body.productId) {
      const product = await prisma.product.findUnique({
        where: { id: body.productId },
        include: { medicine: { include: { monograph: true } } },
      })
      if (!product) throw new HttpError(404, 'Product not found')
      medicineId = medicineId || product.medicineId || undefined
      genericName = genericName || product.genericName || product.medicine?.genericName
      name = name || product.name
      brand = brand || product.brand
      activeIngredients =
        activeIngredients ||
        product.medicine?.monograph?.activeIngredients ||
        product.genericName
    }

    if (medicineId && !activeIngredients) {
      const mono = await prisma.medicineMonograph.findUnique({ where: { medicineId } })
      activeIngredients = mono?.activeIngredients || undefined
      if (!genericName) {
        const medicine = await prisma.medicine.findUnique({ where: { id: medicineId } })
        genericName = medicine?.genericName
        name = name || medicine?.canonicalName
        brand = brand || medicine?.brand
      }
    }

    const bundle = await buildSafetyBundle({
      customerId: req.user!.id,
      medicineId,
      genericName,
      activeIngredients,
      name,
      brand,
      compareMedicationIds: body.medicationIds,
    })
    res.json(bundle)
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check safety request') : error)
  }
})

customerSafetyRouter.get('/monograph/:medicineId', async (req, res, next) => {
  try {
    res.json(await getMedicineMonograph(String(req.params.medicineId)))
  } catch (error) {
    next(error)
  }
})

customerSafetyRouter.post('/interactions/check', async (req, res, next) => {
  try {
    const body = z
      .object({
        items: z
          .array(
            z.object({
              medicineId: z.string().trim().min(1).optional(),
              genericName: z.string().trim().max(120).optional(),
              activeIngredients: z.string().trim().max(300).optional(),
              name: z.string().trim().max(120).optional(),
            }),
          )
          .min(2)
          .max(12),
      })
      .parse(req.body)
    res.json(await checkDrugInteractions({ items: body.items }))
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check items') : error)
  }
})

customerSafetyRouter.post('/allergies/check', async (req, res, next) => {
  try {
    const body = z
      .object({
        medicineId: z.string().trim().min(1).optional(),
        genericName: z.string().trim().max(120).optional(),
        activeIngredients: z.string().trim().max(300).optional(),
        name: z.string().trim().max(120).optional(),
        brand: z.string().trim().max(120).optional(),
      })
      .parse(req.body)
    res.json(
      await checkCustomerAllergies({
        customerId: req.user!.id,
        ...body,
      }),
    )
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check allergy request') : error)
  }
})
