import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'

export type FamilyPermission = 'viewHealth' | 'manageMedications' | 'manageReminders' | 'viewPrescriptions'

export async function resolveFamilyAccess(input: {
  actorId: string
  familyMemberId?: string | null
  permission: FamilyPermission
}) {
  const { actorId, familyMemberId, permission } = input

  // Owner accessing their own family account.
  const ownedMember = await prisma.familyMember.findFirst({
    where: {
      ownerId: actorId,
      isActive: true,
      ...(familyMemberId
        ? { id: familyMemberId }
        : { isSelf: true }),
    },
    select: {
      id: true,
      ownerId: true,
      displayName: true,
      isSelf: true,
    },
  })

  if (ownedMember) {
    return {
      ownerId: actorId,
      familyMemberId: ownedMember.id,
      member: ownedMember,
      accessType: 'owner' as const,
    }
  }

  // A caregiver must explicitly identify the member they are accessing.
  if (!familyMemberId) {
    throw new HttpError(403, 'Select a family member to access')
  }

  const member = await prisma.familyMember.findFirst({
    where: {
      id: familyMemberId,
      isActive: true,
    },
    select: {
      id: true,
      ownerId: true,
      displayName: true,
      isSelf: true,
    },
  })

  if (!member) {
    throw new HttpError(404, 'Family member not found')
  }

  const access = await prisma.caregiverAccess.findUnique({
    where: {
      ownerId_caregiverUserId: {
        ownerId: member.ownerId,
        caregiverUserId: actorId,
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

  if (access?.status !== 'approved' || !access[permission]) {
    throw new HttpError(403, 'You do not have permission to access this family health information')
  }

  return {
    ownerId: member.ownerId,
    familyMemberId: member.id,
    member,
    accessType: 'caregiver' as const,
  }
}
