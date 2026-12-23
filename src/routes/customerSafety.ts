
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
import { resolveFamilyAccess } from '../services/familyAccess.js'
import { notifyCustomer } from '../services/notifications.js'

export const customerSafetyRouter = Router()
customerSafetyRouter.use(requireAuth, requireRole('CUSTOMER'))
// Resolve the patient profile and enforce owner/caregiver permissions.
async function resolveSafetyAccess(
  actorId: string,
  familyMemberId: string | null | undefined,
  permission: 'viewHealth' | 'manageMedications',
) {
  return resolveFamilyAccess({
    actorId,
    familyMemberId,
    permission,
  })
}

// ALLERGIES
customerSafetyRouter.get('/allergies', async (req, res, next) => {
  try {
    const access = await resolveSafetyAccess(
      req.user!.id,
      typeof req.query.familyMemberId === 'string' ? req.query.familyMemberId : undefined,
      'viewHealth',
    )

    const items = await prisma.customerAllergy.findMany({
      where: {
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
      },
      include: { medicine: true },
      orderBy: { createdAt: 'desc' },
    })

    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { allergies: true },
    })

    res.json({ items, legacyFreeText: access.accessType === 'owner' && access.member.isSelf ? (user?.allergies || '') : '' })
  } catch (error) {
    next(error)
  }
})

customerSafetyRouter.post('/allergies', async (req, res, next) => {
  try {
    const body = z.object({
      familyMemberId: z.string().trim().min(1).optional(),
      enteredName: z.string().trim().min(1).max(120),
      genericName: z.string().trim().max(120).optional(),
      reaction: z.string().trim().max(500).optional(),
      medicineId: z.string().trim().min(1).optional(),
    }).parse(req.body)

    const access = await resolveSafetyAccess(
      req.user!.id,
      body.familyMemberId,
      'viewHealth',
    )

    if (access.accessType !== 'owner') {
      throw new HttpError(403, 'Only the account owner can manage allergies')
    }

    let matchStatus: 'matched' | 'manual' | 'uncertain' = 'manual'
    let genericName = body.genericName || ''

    if (body.medicineId) {
      const medicine = await prisma.medicine.findUnique({
        where: { id: body.medicineId },
      })
      if (!medicine) throw new HttpError(404, 'Medicine not found')
      matchStatus = 'matched'
      genericName = genericName || medicine.genericName
    } else if (!genericName) {
      matchStatus = 'uncertain'
    }

    const item = await prisma.customerAllergy.create({
      data: {
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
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
      meta: {
        allergyId: item.id,
        familyMemberId: access.familyMemberId,
        matchStatus,
      },
    })

    res.status(201).json({ item })
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Check allergy')
      : error)
  }
})
customerSafetyRouter.patch('/allergies/:id', async (req, res, next) => {
  try {
    const body = z.object({
      familyMemberId: z.string().trim().min(1).optional(),
      enteredName: z.string().trim().min(1).max(120).optional(),
      genericName: z.string().trim().max(120).optional(),
      reaction: z.string().trim().max(500).optional(),
      medicineId: z.string().trim().min(1).nullable().optional(),
    }).parse(req.body)

    const access = await resolveSafetyAccess(
      req.user!.id,
      body.familyMemberId,
      'viewHealth',
    )

    if (access.accessType !== 'owner') {
      throw new HttpError(403, 'Only the account owner can manage allergies')
    }

    const existing = await prisma.customerAllergy.findFirst({
      where: {
        id: String(req.params.id),
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
      },
    })

    if (!existing) throw new HttpError(404, 'Allergy not found')

    if (body.medicineId) {
      const medicine = await prisma.medicine.findUnique({
        where: { id: body.medicineId },
      })
      if (!medicine) throw new HttpError(404, 'Medicine not found')
    }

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
      meta: { allergyId: item.id, familyMemberId: access.familyMemberId },
    })

    res.json({ item })
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Check allergy')
      : error)
  }
})
customerSafetyRouter.delete('/allergies/:id', async (req, res, next) => {
  try {
    const access = await resolveSafetyAccess(
      req.user!.id,
      typeof req.query.familyMemberId === 'string' ? req.query.familyMemberId : undefined,
      'viewHealth',
    )

    if (access.accessType !== 'owner') {
      throw new HttpError(403, 'Only the account owner can manage allergies')
    }

    const existing = await prisma.customerAllergy.findFirst({
      where: {
        id: String(req.params.id),
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
      },
    })

    if (!existing) throw new HttpError(404, 'Allergy not found')

    await prisma.customerAllergy.delete({ where: { id: existing.id } })

    await writeAudit({
      actorId: req.user!.id,
      action: 'customer_allergy.delete',
      detail: `Allergy removed: ${existing.id}`,
      meta: { allergyId: existing.id, familyMemberId: access.familyMemberId },
    })

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((v) => !Number.isNaN(Date.parse(v)), 'Invalid date').nullable().optional()
const medDetails = z.object({
  dosage: z.string().trim().max(60).optional(),
  instructions: z.string().trim().max(200).optional(),
  purpose: z.string().trim().max(120).optional(),
  expiryDate: day,
  startDate: day,
  endDate: day,
  prescriber: z.string().trim().max(100).optional(),
  notes: z.string().trim().max(500).optional(),
})
function detailData(input: unknown) {
  const { expiryDate, startDate, endDate, ...rest } = medDetails.parse(input)
  const date = (v: string | null | undefined) => (v === undefined ? undefined : v ? new Date(v) : null)
  return { ...rest, expiryDate: date(expiryDate), startDate: date(startDate), endDate: date(endDate) }
}

// PERSONAL MEDICINE CABINET
customerSafetyRouter.get('/medications', async (req, res, next) => {
  try {
    const access = await resolveSafetyAccess(
      req.user!.id,
      typeof req.query.familyMemberId === 'string' ? req.query.familyMemberId : undefined,
      'viewHealth',
    )

    const items = await prisma.customerMedication.findMany({
      where: {
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
        active: true,
      },
      include: { medicine: true },
      orderBy: { createdAt: 'desc' },
    })

    res.json({
      items: items.map((item) => ({
        ...item,
        daysRemaining: Math.floor(item.remainingQuantity / item.dailyUsage),
        lowStock: item.remainingQuantity <= item.lowStockThreshold,
      })),
    })
  } catch (error) {
    next(error)
  }
})

customerSafetyRouter.post('/medications', async (req, res, next) => {
  try {
    const body = z.object({
      familyMemberId: z.string().trim().min(1).optional(),
      enteredName: z.string().trim().min(1).max(120),
      genericName: z.string().trim().max(120).optional(),
      medicineId: z.string().trim().min(1).optional(),
      productId: z.string().trim().min(1).optional(),
      remainingQuantity: z.number().finite().min(0).default(0),
      dailyUsage: z.number().finite().positive().default(1),
      quantityUnit: z.string().trim().min(1).max(30).default('tablets'),
      lowStockThreshold: z.number().finite().min(0).default(3),
    }).parse(req.body)

    const access = await resolveSafetyAccess(
      req.user!.id,
      body.familyMemberId,
      'manageMedications',
    )

    let matchStatus: 'matched' | 'manual' | 'uncertain' = 'manual'
    let genericName = body.genericName || ''

    if (body.medicineId) {
      const medicine = await prisma.medicine.findUnique({
        where: { id: body.medicineId },
      })

      if (!medicine) throw new HttpError(404, 'Medicine not found')

      matchStatus = 'matched'
      genericName = genericName || medicine.genericName
    } else if (!genericName) {
      matchStatus = 'uncertain'
    }

    if (body.productId) {
      const product = await prisma.product.findUnique({
        where: { id: body.productId },
      })
      if (!product) throw new HttpError(404, 'Product not found')
    }

    const item = await prisma.customerMedication.create({
      data: {
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
        enteredName: body.enteredName,
        genericName,
        medicineId: body.medicineId || null,
        productId: body.productId || null,
        matchStatus,
        remainingQuantity: body.remainingQuantity,
        dailyUsage: body.dailyUsage,
        quantityUnit: body.quantityUnit,
        lowStockThreshold: body.lowStockThreshold,
        ...detailData(req.body),
      },
    })

    if (item.remainingQuantity <= item.lowStockThreshold) {
      await notifyCustomer({
        customerId: access.ownerId,
        type: 'low_stock',
        title: 'Cabinet medicine running low',
        body: 'A medicine in the cabinet is at or below its low-stock level. Open Medicine Cabinet to review remaining quantity.',
        data: {
          kind: 'low_stock',
          medicationId: item.id,
          familyMemberId: item.familyMemberId,
        },
      })
    }

    res.status(201).json({
      item: {
        ...item,
        daysRemaining: Math.floor(item.remainingQuantity / item.dailyUsage),
        lowStock: item.remainingQuantity <= item.lowStockThreshold,
      },
    })
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Check medication')
      : error)
  }
})

// EDIT DETAILS
customerSafetyRouter.patch('/medications/:id', async (req, res, next) => {
  try {
    const familyMemberId = typeof req.body?.familyMemberId === 'string' ? req.body.familyMemberId : undefined
    const access = await resolveSafetyAccess(req.user!.id, familyMemberId, 'manageMedications')
    const existing = await prisma.customerMedication.findFirst({
      where: { id: String(req.params.id), customerId: access.ownerId, familyMemberId: access.familyMemberId, active: true },
    })
    if (!existing) throw new HttpError(404, 'Medication not found')
    const item = await prisma.customerMedication.update({ where: { id: existing.id }, data: detailData(req.body) })
    res.json({ item })
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Check medication')
      : error)
  }
})

// MARK AS TAKEN
customerSafetyRouter.post('/medications/:id/take', async (req, res, next) => {
  try {
    const body = z.object({
      quantity: z.number().finite().positive().optional(),
      familyMemberId: z.string().trim().min(1).optional(),
    }).parse(req.body || {})

    const access = await resolveSafetyAccess(
      req.user!.id,
      body.familyMemberId,
      'manageMedications',
    )

    const existing = await prisma.customerMedication.findFirst({
      where: {
        id: String(req.params.id),
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
        active: true,
      },
    })

    if (!existing) throw new HttpError(404, 'Medication not found')

    const amount = body.quantity ?? existing.dailyUsage

    const updated = await prisma.customerMedication.updateMany({
      where: {
        id: existing.id,
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
        active: true,
        remainingQuantity: { gte: amount },
      },
      data: {
        remainingQuantity: { decrement: amount },
        lastTakenAt: new Date(),
      },
    })

    if (updated.count === 0) {
      throw new HttpError(400, 'Not enough medicine remaining')
    }

    const item = await prisma.customerMedication.findUniqueOrThrow({
      where: { id: existing.id },
    })

    const lowStock = item.remainingQuantity <= item.lowStockThreshold
    if (lowStock) {
      await notifyCustomer({
        customerId: access.ownerId,
        type: 'low_stock',
        title: 'Cabinet medicine running low',
        body: 'A medicine in the cabinet is at or below its low-stock level. Open Medicine Cabinet to review remaining quantity.',
        data: {
          kind: 'low_stock',
          medicationId: item.id,
          familyMemberId: item.familyMemberId,
        },
      })
    }

    res.json({
      item,
      daysRemaining: Math.floor(item.remainingQuantity / item.dailyUsage),
      lowStock,
    })
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Check quantity')
      : error)
  }
})

// REMOVE MEDICATION
customerSafetyRouter.delete('/medications/:id', async (req, res, next) => {
  try {
    const access = await resolveSafetyAccess(
      req.user!.id,
      typeof req.query.familyMemberId === 'string' ? req.query.familyMemberId : undefined,
      'manageMedications',
    )

    const existing = await prisma.customerMedication.findFirst({
      where: {
        id: String(req.params.id),
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
      },
    })

    if (!existing) throw new HttpError(404, 'Medication not found')

    await prisma.customerMedication.updateMany({
      where: {
        id: existing.id,
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
      },
      data: { active: false },
    })

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

// MEDICINE SAFETY CHECK
customerSafetyRouter.post('/check', async (req, res, next) => {
  try {
    const body = z.object({
      familyMemberId: z.string().trim().min(1).optional(),
      medicineId: z.string().trim().min(1).optional(),
      productId: z.string().trim().min(1).optional(),
      genericName: z.string().trim().max(120).optional(),
      activeIngredients: z.string().trim().max(300).optional(),
      name: z.string().trim().max(120).optional(),
      brand: z.string().trim().max(120).optional(),
      medicationIds: z.array(z.string().trim().min(1)).max(20).optional(),
    }).parse(req.body)
    const access = await resolveSafetyAccess(
      req.user!.id,
      body.familyMemberId,
      'viewHealth',
    )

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
      const mono = await prisma.medicineMonograph.findUnique({
        where: { medicineId },
      })

      activeIngredients = mono?.activeIngredients || undefined

      if (!genericName) {
        const medicine = await prisma.medicine.findUnique({
          where: { id: medicineId },
        })

        genericName = medicine?.genericName
        name = name || medicine?.canonicalName
        brand = brand || medicine?.brand
      }
    }

    const bundle = await buildSafetyBundle({
      customerId: access.ownerId,
      familyMemberId: access.familyMemberId,
      medicineId,
      genericName,
      activeIngredients,
      name,
      brand,
      compareMedicationIds: body.medicationIds,
    })

    res.json(bundle)
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Check safety request')
      : error)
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
    const body = z.object({
      items: z.array(
        z.object({
          medicineId: z.string().trim().min(1).optional(),
          genericName: z.string().trim().max(120).optional(),
          activeIngredients: z.string().trim().max(300).optional(),
          name: z.string().trim().max(120).optional(),
        }),
      ).min(2).max(12),
    }).parse(req.body)

    res.json(await checkDrugInteractions({ items: body.items }))
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Check items')
      : error)
  }
})

customerSafetyRouter.post('/allergies/check', async (req, res, next) => {
  try {
    const body = z.object({
      familyMemberId: z.string().trim().min(1).optional(),
      medicineId: z.string().trim().min(1).optional(),
      genericName: z.string().trim().max(120).optional(),
      activeIngredients: z.string().trim().max(300).optional(),
      name: z.string().trim().max(120).optional(),
      brand: z.string().trim().max(120).optional(),
    }).parse(req.body)
    const access = await resolveSafetyAccess(
      req.user!.id,
      body.familyMemberId,
      'viewHealth',
    )

    res.json(
      await checkCustomerAllergies({
        customerId: access.ownerId,
        familyMemberId: access.familyMemberId,
        ...body,
      }),
    )
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Check allergy request')
      : error)
  }
})
