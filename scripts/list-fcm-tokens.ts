import 'dotenv/config'
import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()

async function main() {
  const tokens = await prisma.riderDeviceToken.findMany({
    orderBy: { createdAt: 'desc' },
    take: 20,
    select: {
      id: true,
      platform: true,
      createdAt: true,
      token: true,
      rider: { select: { name: true, user: { select: { email: true } } } },
    },
  })

  const safe = tokens.map((t) => ({
    id: t.id,
    rider: t.rider.name,
    email: t.rider.user?.email ?? null,
    platform: t.platform,
    createdAt: t.createdAt,
    tokenLen: t.token.length,
    looksLikeFcm: t.token.length > 80 && !t.token.startsWith('fcm-verify') && !t.token.startsWith('realtime-fcm'),
    preview: `${t.token.slice(0, 18)}…`,
  }))

  console.log(
    JSON.stringify(
      {
        count: safe.length,
        realDeviceTokens: safe.filter((t) => t.looksLikeFcm).length,
        tokens: safe,
      },
      null,
      2,
    ),
  )
}

main()
  .catch((err) => {
    console.error(err)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
