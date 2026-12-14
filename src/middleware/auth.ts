import type { NextFunction, Request, Response } from 'express'
import type { Role } from '@prisma/client'
import { verifyToken, type AuthUser } from '../lib/auth.js'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser
    }
  }
}

async function rejectIfBlocked(user: AuthUser) {
  const row = await prisma.user.findUnique({
    where: { id: user.id },
    select: { blocked: true },
  })
  if (!row || row.blocked) {
    throw new HttpError(403, 'This account is blocked. Contact the pharmacy for help.', 'ACCOUNT_BLOCKED')
  }
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.header('authorization') ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : ''
  if (!token) return next(new HttpError(401, 'Sign in required'))
  try {
    req.user = verifyToken(token)
  } catch {
    return next(new HttpError(401, 'Sign in required'))
  }
  void rejectIfBlocked(req.user)
    .then(() => next())
    .catch((error) => next(error))
}

/** Attach user when a valid Bearer token is present; otherwise continue as guest. */
export function optionalAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.header('authorization') ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : ''
  if (!token) return next()
  try {
    req.user = verifyToken(token)
  } catch {
    // Ignore invalid tokens on public catalog routes.
  }
  if (!req.user) return next()
  void rejectIfBlocked(req.user)
    .then(() => next())
    .catch(() => {
      req.user = undefined
      next()
    })
}

export function requireRole(...roles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user || !roles.includes(req.user.role)) return next(new HttpError(403, 'You do not have access to this'))
    return next()
  }
}

/** @deprecated Prefer await assertStoreAccess from services/permissions */
export function assertStore(user: AuthUser, storeId: string) {
  if (user.role === 'ADMIN') return
  if (user.role === 'STAFF' && user.storeId === storeId) return
  throw new HttpError(403, 'You cannot manage this store')
}

export async function assertStoreAsync(user: AuthUser, storeId: string) {
  const { assertStoreAccess } = await import('../services/permissions.js')
  return assertStoreAccess(user, storeId)
}
