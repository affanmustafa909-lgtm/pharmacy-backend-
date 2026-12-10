import { prisma } from '../lib/prisma.js'

/** Returns the single operational settings row, creating it with defaults on first use. */
export async function getOpsConfig() {
  return prisma.opsConfig.upsert({
    where: { id: 'default' },
    update: {},
    create: { id: 'default' },
  })
}

export type OpsConfigValue = Awaited<ReturnType<typeof getOpsConfig>>
