import type { DeskRole, Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { HttpError } from '../lib/http.js'
import type { AuthUser } from '../lib/auth.js'

export type StoreAccess = {
  storeId: string
  deskRole: DeskRole
  canChangePrice: boolean
  canRefund: boolean
  canVerifyMedicines: boolean
  canModerateProductReviews: boolean
}

export async function loadStoreAccess(user: AuthUser): Promise<StoreAccess[]> {
  if (user.role === 'ADMIN') {
    const stores = await prisma.store.findMany({
      where: { status: { not: 'archived' } },
      select: { id: true },
    })
    return stores.map((store) => ({
      storeId: store.id,
      deskRole: 'OWNER' as const,
      canChangePrice: true,
      canRefund: true,
      canVerifyMedicines: true,
      canModerateProductReviews: true,
    }))
  }
  const assignments = await prisma.storeAssignment.findMany({
    where: { userId: user.id },
    include: { store: { select: { status: true } } },
  })
  return assignments
    .filter((item) => item.store.status !== 'archived')
    .map((item) => ({
      storeId: item.storeId,
      deskRole: item.deskRole,
      canChangePrice: item.canChangePrice,
      canRefund: item.canRefund,
      canVerifyMedicines: item.canVerifyMedicines,
      canModerateProductReviews: item.canModerateProductReviews,
    }))
}

export async function accessibleStoreIds(user: AuthUser): Promise<string[] | null> {
  if (user.role === 'ADMIN') return null
  const access = await loadStoreAccess(user)
  return access.map((item) => item.storeId)
}

export function assertSuperAdmin(user: AuthUser, message = 'Super Admin access is required') {
  if (user.role !== 'ADMIN') {
    throw new HttpError(403, message)
  }
}

export async function resolveAuthorizedStores(
  user: AuthUser,
  requestedStoreId?: string | null,
): Promise<string[] | null> {
  const s = (requestedStoreId ?? '').trim()
  if (s && s !== 'all') {
    await assertStoreAccess(user, s)
    return [s]
  }
  const allowed = await accessibleStoreIds(user)
  if (allowed === null) return null
  if (allowed.length === 0) {
    throw new HttpError(403, 'No pharmacy branch is assigned to this account')
  }
  return allowed
}

export async function assertStoreAccess(
  user: AuthUser,
  storeId: string,
  options?: {
    roles?: DeskRole[]
    requirePrice?: boolean
    requireRefund?: boolean
    requireModerateProductReviews?: boolean
    allowDraft?: boolean
  },
) {
  if (user.role === 'ADMIN') {
    const store = await prisma.store.findUnique({ where: { id: storeId } })
    if (!store) throw new HttpError(404, 'Store not found')
    if (store.status === 'archived' && !options?.allowDraft) throw new HttpError(403, 'This store is archived')
    return {
      storeId,
      deskRole: 'OWNER' as DeskRole,
      canChangePrice: true,
      canRefund: true,
      canVerifyMedicines: true,
      canModerateProductReviews: true,
    }
  }

  const assignment = await prisma.storeAssignment.findUnique({
    where: { userId_storeId: { userId: user.id, storeId } },
    include: { store: true },
  })
  if (!assignment) throw new HttpError(403, 'You cannot manage this store')
  if (assignment.store.status === 'archived') throw new HttpError(403, 'This store is archived')
  if (options?.roles && !options.roles.includes(assignment.deskRole)) {
    throw new HttpError(403, 'Your role cannot perform this action')
  }
  if (options?.requirePrice && !assignment.canChangePrice) {
    throw new HttpError(403, 'Price changes require explicit permission')
  }
  if (options?.requireRefund && !assignment.canRefund) {
    throw new HttpError(403, 'Refunds require explicit permission')
  }
  if (
    options?.requireModerateProductReviews &&
    assignment.deskRole !== 'OWNER' &&
    (!canReviewPrescriptions(assignment.deskRole) || !assignment.canModerateProductReviews)
  ) {
    throw new HttpError(403, 'Product review moderation permission is required for this action')
  }
  return {
    storeId: assignment.storeId,
    deskRole: assignment.deskRole,
    canChangePrice: assignment.canChangePrice,
    canRefund: assignment.canRefund,
    canVerifyMedicines: assignment.canVerifyMedicines,
    canModerateProductReviews: assignment.canModerateProductReviews,
  }
}

export async function assertCanVerifyMedicines(userId: string, role: string) {
  if (role === 'ADMIN') return
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      deskRole: true,
      canVerifyMedicines: true,
      assignments: {
        include: { store: { select: { status: true } } },
      },
    },
  })
  if (!user) {
    throw new HttpError(403, 'Your role cannot verify medicines')
  }
  const activeAssignments = user.assignments.filter((a) => a.store.status !== 'archived')
  const hasAssignmentPermission =
    activeAssignments.length > 0
      ? activeAssignments.some(
          (a) =>
            a.deskRole === 'OWNER' ||
            (canReviewPrescriptions(a.deskRole) && a.canVerifyMedicines),
        )
      : user.deskRole === 'OWNER' ||
        (canReviewPrescriptions(user.deskRole) && user.canVerifyMedicines)

  if (!hasAssignmentPermission) {
    throw new HttpError(403, 'Medicine verification permission is required for this action')
  }
}

export async function assertCanModerateProductReviews(userId: string, role: string) {
  if (role === 'ADMIN') return
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      deskRole: true,
      canModerateProductReviews: true,
      assignments: {
        include: { store: { select: { status: true } } },
      },
    },
  })
  if (!user) {
    throw new HttpError(403, 'Your role cannot moderate product reviews')
  }
  const activeAssignments = user.assignments.filter((a) => a.store.status !== 'archived')
  const hasPermission =
    activeAssignments.length > 0
      ? activeAssignments.some(
          (a) =>
            a.deskRole === 'OWNER' ||
            (canReviewPrescriptions(a.deskRole) && a.canModerateProductReviews),
        )
      : user.deskRole === 'OWNER' ||
        (canReviewPrescriptions(user.deskRole) && user.canModerateProductReviews)

  if (!hasPermission) {
    throw new HttpError(403, 'Product review moderation permission is required for this action')
  }
}

export function canReviewPrescriptions(deskRole: DeskRole) {
  return deskRole === 'OWNER' || deskRole === 'STORE_MANAGER' || deskRole === 'PHARMACIST'
}

export function canManageOrders(deskRole: DeskRole) {
  return deskRole === 'OWNER' || deskRole === 'STORE_MANAGER' || deskRole === 'ORDER_STAFF'
}

export function canManageInventory(deskRole: DeskRole) {
  return deskRole === 'OWNER' || deskRole === 'STORE_MANAGER'
}

export function canInviteStaff(deskRole: DeskRole) {
  return deskRole === 'OWNER'
}

export async function writeAudit(input: {
  actorId?: string | null
  storeId?: string | null
  action: string
  detail?: string
  meta?: Prisma.InputJsonValue
}) {
  return prisma.auditLog.create({
    data: {
      actorId: input.actorId ?? null,
      storeId: input.storeId ?? null,
      action: input.action,
      detail: input.detail ?? '',
      meta: input.meta ?? {},
    },
  })
}
