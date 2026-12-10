import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'

/** Family profiles: people whose medicines a customer manages from one account. */
export const familyRouter = Router()
familyRouter.use(requireAuth, requireRole('CUSTOMER'))

const MAX_MEMBERS = 12

const memberInput = z.object({
  name: z.string().trim().min(1, 'Enter a name').max(80),
  relation: z.string().trim().max(40).default(''),
  birthYear: z
    .number()
    .int()
    .min(1900)
    .max(new Date().getFullYear())
    .nullable()
    .optional(),
  notes: z.string().trim().max(300).default(''),
})

function mapMember(member: { id: string; name: string; relation: string; birthYear: number | null; notes: string }) {
  return { id: member.id, name: member.name, relation: member.relation, birthYear: member.birthYear, notes: member.notes }
}

familyRouter.get('/mine', async (req, res, next) => {
  try {
    const members = await prisma.familyMember.findMany({
      where: { customerId: req.user!.id },
      orderBy: { createdAt: 'asc' },
    })
    res.json({ members: members.map(mapMember) })
  } catch (error) {
    next(error)
  }
})

familyRouter.post('/', async (req, res, next) => {
  try {
    const body = memberInput.parse(req.body)
    const count = await prisma.familyMember.count({ where: { customerId: req.user!.id } })
    if (count >= MAX_MEMBERS) throw new HttpError(400, `You can add up to ${MAX_MEMBERS} family members`)
    const member = await prisma.familyMember.create({
      data: { customerId: req.user!.id, name: body.name, relation: body.relation, birthYear: body.birthYear ?? null, notes: body.notes },
    })
    res.status(201).json({ member: mapMember(member) })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message ?? 'Check the details') : error)
  }
})

familyRouter.patch('/:id', async (req, res, next) => {
  try {
    const body = memberInput.parse(req.body)
    const existing = await prisma.familyMember.findFirst({ where: { id: req.params.id, customerId: req.user!.id } })
    if (!existing) throw new HttpError(404, 'Family member not found')
    const member = await prisma.familyMember.update({
      where: { id: existing.id },
      data: { name: body.name, relation: body.relation, birthYear: body.birthYear ?? null, notes: body.notes },
    })
    // Keep the name shown on this member's reminders in step with the profile.
    await prisma.reminder.updateMany({ where: { customerId: req.user!.id, memberId: member.id }, data: { memberName: member.name } })
    res.json({ member: mapMember(member) })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message ?? 'Check the details') : error)
  }
})

familyRouter.delete('/:id', async (req, res, next) => {
  try {
    const existing = await prisma.familyMember.findFirst({ where: { id: req.params.id, customerId: req.user!.id } })
    if (!existing) throw new HttpError(404, 'Family member not found')
    await prisma.familyMember.delete({ where: { id: existing.id } })
    // Reminders stay, but are no longer tied to the removed person.
    await prisma.reminder.updateMany({ where: { customerId: req.user!.id, memberId: existing.id }, data: { memberId: null } })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})
