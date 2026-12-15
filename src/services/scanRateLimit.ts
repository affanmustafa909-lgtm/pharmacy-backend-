import type { NextFunction, Request, Response } from 'express'
import { HttpError } from '../lib/http.js'

type Bucket = { timestamps: number[] }

const buckets = new Map<string, Bucket>()

/** Sliding-window rate limit for CPU-heavy OCR/analyze endpoints. */
export function scanAnalyzeRateLimit(options?: { windowMs?: number; max?: number }) {
  const windowMs = options?.windowMs ?? 60_000
  const max = options?.max ?? 20

  return (req: Request, _res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown'
    const userId = req.user?.id || 'anon'
    const key = `${ip}:${userId}`
    const now = Date.now()
    const bucket = buckets.get(key) || { timestamps: [] }
    bucket.timestamps = bucket.timestamps.filter((t) => now - t < windowMs)
    if (bucket.timestamps.length >= max) {
      return next(new HttpError(429, 'Too many scan requests. Please wait a moment and try again.'))
    }
    bucket.timestamps.push(now)
    buckets.set(key, bucket)
    return next()
  }
}

/** Test helper — clear buckets between cases. */
export function resetScanRateLimitForTests() {
  buckets.clear()
}
