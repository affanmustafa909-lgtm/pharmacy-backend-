import { prisma } from './prisma.js'

const DB_PROBE_TIMEOUT_MS = 2000

export type DbHealth = {
  ok: boolean
  latencyMs: number | null
}

/** Lightweight DB readiness probe — SELECT 1 with a hard timeout. */
export async function checkDatabaseHealth(): Promise<DbHealth> {
  const started = Date.now()
  try {
    await Promise.race([
      prisma.$queryRaw`SELECT 1`,
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('database probe timeout')), DB_PROBE_TIMEOUT_MS)
      }),
    ])
    return { ok: true, latencyMs: Date.now() - started }
  } catch {
    return { ok: false, latencyMs: null }
  }
}
