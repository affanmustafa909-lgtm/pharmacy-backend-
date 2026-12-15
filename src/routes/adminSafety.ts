import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { assertCanVerifyMedicines, writeAudit } from '../services/permissions.js'
import { upsertVerifiedInteraction } from '../services/medicineSafety.js'

export const adminSafetyRouter = Router()
adminSafetyRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

async function assertCanManageSafety(userId: string, role: string) {
  await assertCanVerifyMedicines(userId, role)
}

adminSafetyRouter.get('/overview', async (req, res, next) => {
  try {
    await assertCanManageSafety(req.user!.id, req.user!.role)
    const [
      monographsTotal,
      monographsUnverified,
      monographsVerified,
      interactionsTotal,
      interactionsUnverified,
      interactionsVerified,
      allergyCount,
      medicationCount,
      safetyReports,
    ] = await Promise.all([
      prisma.medicineMonograph.count(),
      prisma.medicineMonograph.count({
        where: { verificationStatus: { in: ['unverified', 'incomplete'] } },
      }),
      prisma.medicineMonograph.count({ where: { verificationStatus: 'verified' } }),
      prisma.drugInteraction.count(),
      prisma.drugInteraction.count({
        where: { verificationStatus: { in: ['unverified', 'incomplete'] } },
      }),
      prisma.drugInteraction.count({ where: { verificationStatus: 'verified' } }),
      prisma.customerAllergy.count(),
      prisma.customerMedication.count({ where: { active: true } }),
      prisma.medicineInfoReport.count({
        where: {
          status: { in: ['open', 'investigating', 'needs_information'] },
        },
      }),
    ])
    res.json({
      stats: {
        monographsTotal,
        monographsUnverified,
        monographsVerified,
        interactionsTotal,
        interactionsUnverified,
        interactionsVerified,
        allergyCount,
        medicationCount,
        safetyReports,
      },
    })
  } catch (error) {
    next(error)
  }
})

adminSafetyRouter.get('/monographs', async (req, res, next) => {
  try {
    await assertCanManageSafety(req.user!.id, req.user!.role)
    const page = Math.max(1, Number(req.query.page || 1))
    const limit = Math.min(50, Math.max(1, Number(req.query.limit || 20)))
    const status = String(req.query.status || '').trim()
    const q = String(req.query.q || '').trim()
    const where = {
      ...(status ? { verificationStatus: status as 'unverified' | 'verified' | 'rejected' | 'incomplete' } : {}),
      ...(q
        ? {
            OR: [
              { genericName: { contains: q, mode: 'insensitive' as const } },
              { brandNames: { contains: q, mode: 'insensitive' as const } },
              { activeIngredients: { contains: q, mode: 'insensitive' as const } },
              { medicine: { canonicalName: { contains: q, mode: 'insensitive' as const } } },
            ],
          }
        : {}),
    }
    const [total, items] = await Promise.all([
      prisma.medicineMonograph.count({ where }),
      prisma.medicineMonograph.findMany({
        where,
        include: {
          medicine: true,
          reviewer: { select: { id: true, name: true, email: true } },
        },
        orderBy: { updatedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ])
    res.json({ total, page, limit, items })
  } catch (error) {
    next(error)
  }
})

adminSafetyRouter.get('/monographs/:medicineId', async (req, res, next) => {
  try {
    await assertCanManageSafety(req.user!.id, req.user!.role)
    const medicineId = String(req.params.medicineId)
    const medicine = await prisma.medicine.findUnique({ where: { id: medicineId } })
    if (!medicine) throw new HttpError(404, 'Medicine not found')
    const monograph = await prisma.medicineMonograph.findUnique({
      where: { medicineId },
      include: { reviewer: { select: { id: true, name: true, email: true } } },
    })
    res.json({ medicine, monograph })
  } catch (error) {
    next(error)
  }
})

adminSafetyRouter.put('/monographs/:medicineId', async (req, res, next) => {
  try {
    await assertCanManageSafety(req.user!.id, req.user!.role)
    const medicineId = String(req.params.medicineId)
    const medicine = await prisma.medicine.findUnique({ where: { id: medicineId } })
    if (!medicine) throw new HttpError(404, 'Medicine not found')
    const body = z
      .object({
        genericName: z.string().trim().max(200).optional(),
        brandNames: z.string().trim().max(500).optional(),
        activeIngredients: z.string().trim().max(500).optional(),
        strengthForm: z.string().trim().max(200).optional(),
        indications: z.string().trim().max(4000).optional(),
        commonSideEffects: z.string().trim().max(4000).optional(),
        seriousWarnings: z.string().trim().max(4000).optional(),
        precautions: z.string().trim().max(4000).optional(),
        storage: z.string().trim().max(2000).optional(),
        rxRequiredNote: z.string().trim().max(500).optional(),
        contraindications: z.string().trim().max(4000).optional(),
        sourceName: z.string().trim().max(200).optional(),
        sourceReference: z.string().trim().max(500).optional(),
        reviewNotes: z.string().trim().max(2000).optional(),
        verificationStatus: z.enum(['unverified', 'verified', 'rejected', 'incomplete']).optional(),
      })
      .parse(req.body)

    const current = await prisma.medicineMonograph.findUnique({ where: { medicineId } })
    const nextStatus = body.verificationStatus || current?.verificationStatus || 'unverified'
    if (nextStatus === 'verified') {
      const sourceName = body.sourceName ?? current?.sourceName ?? ''
      const sourceReference = body.sourceReference ?? current?.sourceReference ?? ''
      if (!sourceName.trim() || !sourceReference.trim()) {
        throw new HttpError(400, 'Source name and reference are required to verify medicine information')
      }
    }

    const data = {
      genericName: body.genericName ?? current?.genericName ?? medicine.genericName,
      brandNames: body.brandNames ?? current?.brandNames ?? medicine.brand,
      activeIngredients:
        body.activeIngredients ?? current?.activeIngredients ?? medicine.genericName,
      strengthForm:
        body.strengthForm ??
        current?.strengthForm ??
        [medicine.strength, medicine.dosageForm].filter(Boolean).join(' '),
      indications: body.indications ?? current?.indications ?? '',
      commonSideEffects: body.commonSideEffects ?? current?.commonSideEffects ?? '',
      seriousWarnings: body.seriousWarnings ?? current?.seriousWarnings ?? '',
      precautions: body.precautions ?? current?.precautions ?? '',
      storage: body.storage ?? current?.storage ?? '',
      rxRequiredNote: body.rxRequiredNote ?? current?.rxRequiredNote ?? '',
      contraindications: body.contraindications ?? current?.contraindications ?? '',
      sourceName: body.sourceName ?? current?.sourceName ?? '',
      sourceReference: body.sourceReference ?? current?.sourceReference ?? '',
      reviewNotes: body.reviewNotes ?? current?.reviewNotes ?? '',
      verificationStatus: nextStatus,
      lastVerifiedAt: nextStatus === 'verified' ? new Date() : current?.lastVerifiedAt ?? null,
      reviewerId: req.user!.id,
    }

    const monograph = await prisma.medicineMonograph.upsert({
      where: { medicineId },
      create: { medicineId, ...data },
      update: data,
      include: {
        medicine: true,
        reviewer: { select: { id: true, name: true, email: true } },
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      action:
        nextStatus === 'verified'
          ? 'medicine_monograph.verify'
          : nextStatus === 'rejected'
            ? 'medicine_monograph.reject'
            : 'medicine_monograph.update',
      detail: `Monograph ${medicineId} → ${nextStatus}`,
      meta: { medicineId, monographId: monograph.id, verificationStatus: nextStatus },
    })

    res.json({ monograph })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Invalid monograph') : error)
  }
})

adminSafetyRouter.get('/interactions', async (req, res, next) => {
  try {
    await assertCanManageSafety(req.user!.id, req.user!.role)
    const page = Math.max(1, Number(req.query.page || 1))
    const limit = Math.min(50, Math.max(1, Number(req.query.limit || 20)))
    const status = String(req.query.status || '').trim()
    const q = String(req.query.q || '').trim()
    const where = {
      ...(status ? { verificationStatus: status as 'unverified' | 'verified' | 'rejected' | 'incomplete' } : {}),
      ...(q
        ? {
            OR: [
              { ingredientA: { contains: q, mode: 'insensitive' as const } },
              { ingredientB: { contains: q, mode: 'insensitive' as const } },
              { summary: { contains: q, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    }
    const [total, items] = await Promise.all([
      prisma.drugInteraction.count({ where }),
      prisma.drugInteraction.findMany({
        where,
        include: {
          reviewer: { select: { id: true, name: true, email: true } },
          medicineA: true,
          medicineB: true,
        },
        orderBy: { updatedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ])
    res.json({ total, page, limit, items })
  } catch (error) {
    next(error)
  }
})

adminSafetyRouter.post('/interactions', async (req, res, next) => {
  try {
    await assertCanManageSafety(req.user!.id, req.user!.role)
    const body = z
      .object({
        ingredientA: z.string().trim().min(1).max(120),
        ingredientB: z.string().trim().min(1).max(120),
        severity: z.enum(['minor', 'moderate', 'major', 'contraindicated', 'unknown']),
        summary: z.string().trim().min(1).max(1000),
        concern: z.string().trim().max(2000).optional(),
        nextStep: z.string().trim().max(1000).optional(),
        sourceName: z.string().trim().min(1).max(200),
        sourceReference: z.string().trim().min(1).max(500),
        medicineAId: z.string().trim().min(1).optional(),
        medicineBId: z.string().trim().min(1).optional(),
        verify: z.boolean().optional(),
      })
      .parse(req.body)
    const row = await upsertVerifiedInteraction({
      reviewerId: req.user!.id,
      ...body,
      verify: body.verify !== false,
    })
    res.status(201).json({ item: row })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Invalid interaction') : error)
  }
})

adminSafetyRouter.post('/interactions/:id/decision', async (req, res, next) => {
  try {
    await assertCanManageSafety(req.user!.id, req.user!.role)
    const body = z
      .object({
        action: z.enum(['verify', 'reject', 'unverify']),
        notes: z.string().trim().max(2000).optional(),
      })
      .parse(req.body)
    const existing = await prisma.drugInteraction.findUnique({ where: { id: String(req.params.id) } })
    if (!existing) throw new HttpError(404, 'Interaction not found')
    const verificationStatus =
      body.action === 'verify' ? 'verified' : body.action === 'reject' ? 'rejected' : 'unverified'
    if (verificationStatus === 'verified' && (!existing.sourceName || !existing.sourceReference)) {
      throw new HttpError(400, 'Source name and reference are required before verification')
    }
    const item = await prisma.drugInteraction.update({
      where: { id: existing.id },
      data: {
        verificationStatus,
        lastVerifiedAt: verificationStatus === 'verified' ? new Date() : existing.lastVerifiedAt,
        reviewerId: req.user!.id,
        reviewNotes: body.notes || existing.reviewNotes,
      },
    })
    await writeAudit({
      actorId: req.user!.id,
      action: `drug_interaction.${body.action}`,
      detail: `Interaction ${item.id} → ${verificationStatus}`,
      meta: { interactionId: item.id, verificationStatus },
    })
    res.json({ item })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Invalid decision') : error)
  }
})

adminSafetyRouter.get('/audit', async (req, res, next) => {
  try {
    await assertCanManageSafety(req.user!.id, req.user!.role)
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 40)))
    const items = await prisma.auditLog.findMany({
      where: {
        OR: [
          { action: { startsWith: 'medicine_monograph.' } },
          { action: { startsWith: 'drug_interaction.' } },
          { action: { startsWith: 'customer_allergy.' } },
        ],
      },
      include: { actor: { select: { id: true, name: true, email: true } } },
      orderBy: { createdAt: 'desc' },
      take: limit,
    })
    res.json({ items })
  } catch (error) {
    next(error)
  }
})
