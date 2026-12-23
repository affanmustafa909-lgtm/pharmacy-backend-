import { Router } from 'express'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { notifyCustomer } from '../services/notifications.js'
import { writeAudit } from '../services/permissions.js'

export const adminFamilyRouter = Router()
adminFamilyRouter.use(requireAuth, requireRole('ADMIN'))

const person = { select: { id: true, name: true, email: true } }

// Summary aur customers list
adminFamilyRouter.get('/', async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim()
    const members = { isActive: true, isSelf: false }
    const [profiles, pending, approved, customers] = await Promise.all([
      prisma.familyMember.count({ where: members }),
      prisma.caregiverAccess.count({ where: { status: 'requested' } }),
      prisma.caregiverAccess.count({ where: { status: 'approved' } }),
      prisma.user.findMany({
        where: {
          role: 'CUSTOMER',
          familyMembers: { some: members },
          ...(q ? { OR: [
            { name: { contains: q, mode: 'insensitive' as const } },
            { email: { contains: q, mode: 'insensitive' as const } },
          ] } : {}),
        },
        select: { id: true, name: true, email: true, _count: { select: { familyMembers: { where: members } } } },
        orderBy: { name: 'asc' },
        take: 100,
      }),
    ])
    res.json({ summary: { profiles, pending, approved }, customers })
  } catch (error) {
    next(error)
  }
})

// Caregiver requests
adminFamilyRouter.get('/access', async (_req, res, next) => {
  try {
    const items = await prisma.caregiverAccess.findMany({
      include: { owner: person, caregiver: person },
      orderBy: { createdAt: 'desc' },
      take: 100,
    })
    res.json({ items })
  } catch (error) {
    next(error)
  }
})

// Ek customer ke members (health data ke baghair)
adminFamilyRouter.get('/customers/:id', async (req, res, next) => {
  try {
    const items = await prisma.familyMember.findMany({
      where: { ownerId: String(req.params.id), isActive: true },
      select: { id: true, displayName: true, relationship: true, dateOfBirth: true, gender: true, isSelf: true },
      orderBy: { createdAt: 'asc' },
    })
    res.json({ items })
  } catch (error) {
    next(error)
  }
})

// Health details: dekhne ka record banta hai
adminFamilyRouter.get('/members/:id', async (req, res, next) => {
  try {
    const item = await prisma.familyMember.findUnique({
      where: { id: String(req.params.id) },
      include: {
        allergies: { select: { enteredName: true, reaction: true } },
        medications: { where: { active: true }, select: { enteredName: true } },
      },
    })
    if (!item) throw new HttpError(404, 'Family member not found')
    await writeAudit({
      actorId: req.user!.id,
      action: 'family_member.admin_view',
      detail: 'Admin viewed family health details',
      meta: { familyMemberId: item.id },
    })
    res.json({ item })
  } catch (error) {
    next(error)
  }
})

// Access revoke (wajah zaroori)
adminFamilyRouter.post('/access/:id/revoke', async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim().slice(0, 300)
    if (!reason) throw new HttpError(400, 'Reason is required')
    const existing = await prisma.caregiverAccess.findUnique({ where: { id: String(req.params.id) } })
    if (!existing || existing.status !== 'approved') throw new HttpError(404, 'Approved access not found')

    await prisma.caregiverAccess.update({
      where: { id: existing.id },
      data: {
        status: 'revoked', revokedAt: new Date(),
        viewHealth: false, manageMedications: false, manageReminders: false, viewPrescriptions: false,
      },
    })
    await writeAudit({
      actorId: req.user!.id,
      action: 'caregiver_access.admin_revoke',
      detail: reason,
      meta: { accessId: existing.id },
    })
    for (const customerId of [existing.ownerId, existing.caregiverUserId]) {
      await notifyCustomer({
        customerId,
        type: 'caregiver_revoked',
        title: 'Caregiver access removed',
        body: 'Caregiver access was removed by Hera support.',
        data: { kind: 'caregiver_access', accessId: existing.id, status: 'revoked' },
      })
    }
    res.json({ ok: true })
  } catch (error) {
    next(error)
  }
})
