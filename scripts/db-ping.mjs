import { PrismaClient } from '@prisma/client'

const prisma = new PrismaClient()
try {
  const rows = await prisma.$queryRaw`SELECT now() AS now, current_database() AS db, current_user AS usr`
  const reminders = await prisma.reminder.count()
  console.log(JSON.stringify({ ok: true, rows, reminders }, null, 2))
} catch (error) {
  console.error('DB_PING_FAILED', error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await prisma.$disconnect()
}
