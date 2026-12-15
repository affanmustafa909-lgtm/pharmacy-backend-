import type { NextFunction, Request, Response } from 'express'
import { HttpError } from '../lib/http.js'

export function errorHandler(
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
) {
  if (err instanceof HttpError) {
    res.status(err.status).json({
      message: err.message,
      ...(err.code ? { code: err.code } : {}),
    })
    return
  }

  console.error('BACKEND ERROR:', err)

  // Never leak Prisma/SQL internals or filesystem paths to mobile clients.
  const raw = err instanceof Error ? err.message : String(err)
  const looksInternal = /prisma\.|invalid `prism|E:\\|ENOENT|SQLSTATE|invocation in/i.test(raw)
  res.status(500).json({
    message: looksInternal ? 'Server error. Please try again.' : raw || 'Something went wrong',
    code: 'INTERNAL_ERROR',
  })
}
