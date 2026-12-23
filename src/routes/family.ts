import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { sendEmail } from '../services/email.js'
import { notifyCustomer } from '../services/notifications.js'
import { writeAudit } from '../services/permissions.js'

export const familyRouter = Router()
familyRouter.use(requireAuth, requireRole('CUSTOMER'))

const profileFields = {
  displayName: z.string().trim().min(1).max(100),
  relationship: z.enum([
    'self', 'spouse', 'parent', 'child', 'sibling', 'grandparent', 'other',
  ]).default('other'),
  dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  gender: z.string().trim().max(30).default(''),
}

// Ek email par 24 ghante mein ek hi invite (spam se bachao)
const invitedAt = new Map<string, number>()

const detailFields = {
  bloodGroup: z.enum(['', 'A+', 'A-', 'B+', 'B-', 'AB+', 'AB-', 'O+', 'O-']).optional(),
  phone: z.string().trim().max(20).optional(),
  heightCm: z.number().min(20).max(260).nullable().optional(),
  weightKg: z.number().min(1).max(400).nullable().optional(),
  conditions: z.string().trim().max(500).optional(),
  emergencyName: z.string().trim().max(100).optional(),
  emergencyPhone: z.string().trim().max(20).optional(),
  notes: z.string().trim().max(1000).optional(),
}

async function getOwnedMember(ownerId: string, memberId: string) {
  const member = await prisma.familyMember.findFirst({
    where: { id: memberId, ownerId, isActive: true },
  })
  if (!member) throw new HttpError(404, 'Family member not found')
  return member
}

// LIST PROFILES
familyRouter.get('/', async (req, res, next) => {
  try {
    const items = await prisma.familyMember.findMany({
      where: { ownerId: req.user!.id, isActive: true },
      orderBy: [{ isSelf: 'desc' }, { createdAt: 'asc' }],
      include: {
        _count: {
          select: {
            allergies: true,
            medications: true,
            reminders: true,
            prescriptions: true,
            orders: true,
          },
        },
      },
    })
    res.json({ items })
  } catch (error) {
    next(error)
  }
})

// CREATE PROFILE
familyRouter.post('/', async (req, res, next) => {
  try {
    const body = z.object(profileFields).parse(req.body)
    const details = z.object(detailFields).parse(req.body)

    if (body.relationship === 'self') {
      throw new HttpError(400, 'Self profile already exists')
    }

    const count = await prisma.familyMember.count({
      where: { ownerId: req.user!.id, isActive: true },
    })
    if (count >= 21) throw new HttpError(400, 'Family profile limit reached')

    const item = await prisma.familyMember.create({
      data: {
        ownerId: req.user!.id,
        displayName: body.displayName,
        relationship: body.relationship,
        dateOfBirth: body.dateOfBirth ? new Date(`${body.dateOfBirth}T00:00:00.000Z`) : null,
        gender: body.gender,
        ...details,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'family_member.create',
      detail: `Family profile created: ${item.displayName}`,
      meta: { familyMemberId: item.id },
    })

    res.status(201).json({ item })
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Invalid family profile')
      : error)
  }
})

// UPDATE PROFILE
familyRouter.patch('/:id', async (req, res, next) => {
  try {
    const details = z.object(detailFields).parse(req.body)
    const body = z.object({
      displayName: profileFields.displayName.optional(),
      relationship: profileFields.relationship.optional(),
      dateOfBirth: profileFields.dateOfBirth,
      gender: profileFields.gender.optional(),
    }).parse(req.body)

    const existing = await getOwnedMember(req.user!.id, String(req.params.id))
    if (req.body?.relationship === undefined) body.relationship = undefined
    if (req.body?.gender === undefined) body.gender = undefined
    const basic = ['displayName', 'relationship', 'dateOfBirth', 'gender'].some((k) => req.body?.[k] !== undefined)
    if (!basic && Object.keys(details).length === 0) throw new HttpError(400, 'Provide at least one field to update')
    if (existing.isSelf && basic) throw new HttpError(400, 'Use account settings to update your own profile')

    const item = await prisma.familyMember.update({
      where: { id: existing.id },
      data: {
        ...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
        ...(body.relationship !== undefined ? { relationship: body.relationship } : {}),
        ...(body.dateOfBirth !== undefined
          ? { dateOfBirth: body.dateOfBirth ? new Date(`${body.dateOfBirth}T00:00:00.000Z`) : null }
          : {}),
        ...(body.gender !== undefined ? { gender: body.gender } : {}),
        ...details,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'family_member.update',
      detail: `Family profile updated: ${item.displayName}`,
      meta: { familyMemberId: item.id },
    })

    res.json({ item })
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Invalid family profile')
      : error)
  }
})

// DEACTIVATE PROFILE (preserves history)
familyRouter.delete('/:id', async (req, res, next) => {
  try {
    const existing = await getOwnedMember(req.user!.id, String(req.params.id))
    if (existing.isSelf) throw new HttpError(400, 'The primary profile cannot be deactivated')

    await prisma.familyMember.update({
      where: { id: existing.id },
      data: { isActive: false },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'family_member.deactivate',
      detail: `Family profile deactivated: ${existing.displayName}`,
      meta: { familyMemberId: existing.id },
    })

    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

// OWNER: LIST CAREGIVER ACCESS
familyRouter.get('/caregivers', async (req, res, next) => {
  try {
    const items = await prisma.caregiverAccess.findMany({
      where: { ownerId: req.user!.id },
      include: {
        caregiver: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    })
    res.json({ items })
  } catch (error) {
    next(error)
  }
})

// CAREGIVER: LIST INCOMING REQUESTS AND APPROVED ACCESS
familyRouter.get('/caregiver-access', async (req, res, next) => {
  try {
    const items = await prisma.caregiverAccess.findMany({
      where: { caregiverUserId: req.user!.id },
      include: {
        owner: { select: { id: true, name: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
    })
    res.json({ items })
  } catch (error) {
    next(error)
  }
})

// CAREGIVER: LIST OWNER'S ACTIVE FAMILY MEMBERS
familyRouter.get('/caregiver-access/:ownerId/members', async (req, res, next) => {
  try {
    const ownerId = String(req.params.ownerId)

    const access = await prisma.caregiverAccess.findUnique({
      where: {
        ownerId_caregiverUserId: {
          ownerId,
          caregiverUserId: req.user!.id,
        },
      },
      select: {
        status: true,
        viewHealth: true,
        manageMedications: true,
        manageReminders: true,
        viewPrescriptions: true,
      },
    })

    if (access?.status !== 'approved') {
      throw new HttpError(403, 'Approved caregiver access is required')
    }

    const items = await prisma.familyMember.findMany({
      where: { ownerId, isActive: true },
      orderBy: [{ isSelf: 'desc' }, { createdAt: 'asc' }],
      include: {
        _count: {
          select: {
            allergies: true,
            medications: true,
            reminders: true,
            prescriptions: true,
            orders: true,
          },
        },
      },
    })

    res.json({
      items,
      access: {
        viewHealth: access.viewHealth,
        manageMedications: access.manageMedications,
        manageReminders: access.manageReminders,
        viewPrescriptions: access.viewPrescriptions,
      },
    })
  } catch (error) {
    next(error)
  }
})

// CAREGIVER: REQUEST ACCESS TO ANOTHER CUSTOMER ACCOUNT
familyRouter.post('/caregivers/request', async (req, res, next) => {
  try {
    const body = z.object({
      ownerEmail: z.string().trim().email().max(254),
    }).parse(req.body)

    const owner = await prisma.user.findUnique({
      where: { email: body.ownerEmail.toLowerCase() },
      select: { id: true, name: true, role: true },
    })

    if (!owner) {
      const email = body.ownerEmail.toLowerCase()
      const link = process.env.APP_DOWNLOAD_URL
      if (!link) throw new HttpError(404, 'Customer account not found')

      if (Date.now() - (invitedAt.get(email) ?? 0) < 24 * 60 * 60 * 1000) {
        throw new HttpError(429, 'Invite already sent to this email. Try again tomorrow.')
      }
      invitedAt.set(email, Date.now())

      sendEmail(email, 'You are invited to Hera',
        `Someone wants to connect with you on Hera family healthcare.\n\nDownload the app: ${link}\n\nSign up with this email address (${email}), then ask them to send the request again.`)

      throw new HttpError(404, 'No Hera account yet. We are emailing them a download link. Send the request again after they sign up.')
    }
    if (owner.role !== 'CUSTOMER') {
      throw new HttpError(404, 'Customer account not found')
    }
    if (owner.id === req.user!.id) {
      throw new HttpError(400, 'You cannot request access to your own account')
    }

    const existing = await prisma.caregiverAccess.findUnique({
      where: {
        ownerId_caregiverUserId: {
          ownerId: owner.id,
          caregiverUserId: req.user!.id,
        },
      },
    })

    if (existing?.status === 'approved') {
      throw new HttpError(409, 'Access is already approved')
    }
    if (existing?.status === 'requested') {
      throw new HttpError(409, 'Access request is already pending')
    }

    const item = await prisma.caregiverAccess.upsert({
      where: {
        ownerId_caregiverUserId: {
          ownerId: owner.id,
          caregiverUserId: req.user!.id,
        },
      },
      create: {
        ownerId: owner.id,
        caregiverUserId: req.user!.id,
      },
      update: {
        status: 'requested',
        viewHealth: false,
        manageMedications: false,
        manageReminders: false,
        viewPrescriptions: false,
        requestedAt: new Date(),
        approvedAt: null,
        revokedAt: null,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: 'caregiver_access.request',
      detail: 'Caregiver access requested',
      meta: { accessId: item.id, ownerId: owner.id },
    })

    await notifyCustomer({
      customerId: owner.id,
      type: 'caregiver_request',
      title: 'Caregiver request',
      body: 'Someone requested caregiver access to your family health account. Review the request in Family Healthcare.',
      data: { kind: 'caregiver_request', accessId: item.id },
    })

    sendEmail(
      body.ownerEmail.toLowerCase(),
      'Hera: Caregiver access request',
      'Someone requested caregiver access to your family health account. Open the Hera app and go to Family Healthcare to review it.'
        + (process.env.APP_DOWNLOAD_URL
          ? `\n\nApp not installed on this phone? Download it: ${process.env.APP_DOWNLOAD_URL}`
          : ''),
    )

    res.status(201).json({ item, ownerName: owner.name })
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, 'A valid owner email is required')
      : error)
  }
})

// OWNER: APPROVE, REJECT, UPDATE PERMISSIONS OR REVOKE
familyRouter.patch('/caregivers/:id', async (req, res, next) => {
  try {
    const body = z.object({
      status: z.enum(['approved', 'rejected', 'revoked']),
      viewHealth: z.boolean().optional(),
      manageMedications: z.boolean().optional(),
      manageReminders: z.boolean().optional(),
      viewPrescriptions: z.boolean().optional(),
    }).parse(req.body)

    const existing = await prisma.caregiverAccess.findFirst({
      where: { id: String(req.params.id), ownerId: req.user!.id },
    })
    if (!existing) throw new HttpError(404, 'Caregiver request not found')

    if (body.status === 'approved' && existing.status === 'revoked') {
      throw new HttpError(400, 'Caregiver must submit a new access request')
    }

    const approved = body.status === 'approved'
    const item = await prisma.caregiverAccess.update({
      where: { id: existing.id },
      data: {
        status: body.status,
        viewHealth: approved ? (body.viewHealth ?? existing.viewHealth) : false,
        manageMedications: approved ? (body.manageMedications ?? existing.manageMedications) : false,
        manageReminders: approved ? (body.manageReminders ?? existing.manageReminders) : false,
        viewPrescriptions: approved ? (body.viewPrescriptions ?? existing.viewPrescriptions) : false,
        approvedAt: approved ? new Date() : existing.approvedAt,
        revokedAt: body.status === 'revoked' ? new Date() : null,
      },
      include: {
        caregiver: { select: { id: true, name: true, email: true } },
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      action: `caregiver_access.${body.status}`,
      detail: `Caregiver access ${body.status}`,
      meta: { accessId: item.id, caregiverUserId: item.caregiverUserId },
    })

    const caregiverCopy =
      body.status === 'approved'
        ? {
            title: 'Caregiver access approved',
            body: 'Your caregiver request was approved. Open Family Healthcare to see the access you were given.',
          }
        : body.status === 'rejected'
          ? {
              title: 'Caregiver request declined',
              body: 'Your caregiver request was declined.',
            }
          : {
              title: 'Caregiver access removed',
              body: 'Caregiver access to a family account was removed.',
            }
    await notifyCustomer({
      customerId: item.caregiverUserId,
      type: `caregiver_${body.status}`,
      title: caregiverCopy.title,
      body: caregiverCopy.body,
      data: { kind: 'caregiver_access', accessId: item.id, status: body.status },
    })

    // Permission badalne par dobara email na jaye
    if (existing.status !== body.status) {
      sendEmail(item.caregiver.email, caregiverCopy.title, caregiverCopy.body)
    }

    res.json({ item })
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Invalid caregiver permissions')
      : error)
  }
})