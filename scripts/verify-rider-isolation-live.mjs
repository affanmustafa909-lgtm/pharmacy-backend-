/**
 * Live verification with existing riders Alex + umer (no new customer orders).
 */
import { PrismaClient } from '@prisma/client'
import jwt from 'jsonwebtoken'
import { readFileSync } from 'node:fs'

const prisma = new PrismaClient()
const base = process.env.API_BASE || 'http://127.0.0.1:4000'

function loadJwtSecret() {
  try {
    const env = readFileSync(new URL('../.env', import.meta.url), 'utf8')
    const match = env.match(/^JWT_SECRET=(.+)$/m)
    if (match) return match[1].trim().replace(/^["']|["']$/g, '')
  } catch {
    /* fall through */
  }
  return process.env.JWT_SECRET || 'dev-secret'
}

function tokenFor(user) {
  return jwt.sign(
    {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: 'RIDER',
      storeId: null,
    },
    loadJwtSecret(),
    { expiresIn: '1h' },
  )
}

async function api(method, path, token) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}` },
  })
  const text = await res.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  return { status: res.status, body }
}

const alex = await prisma.rider.findFirst({
  where: { name: 'Alex Rider' },
  include: { user: true },
})
const umer = await prisma.rider.findFirst({
  where: { name: 'umer' },
  include: { user: true },
})
if (!alex?.user || !umer?.user) {
  console.error('Missing Alex or umer rider/user')
  process.exit(1)
}

const tokenAlex = tokenFor(alex.user)
const tokenUmer = tokenFor(umer.user)

const alexOrders = await api('GET', '/rider/orders?includeCompleted=1', tokenAlex)
const umerOrders = await api('GET', '/rider/orders?includeCompleted=1', tokenUmer)
const alexNotes = await api('GET', '/rider/notifications', tokenAlex)
const umerNotes = await api('GET', '/rider/notifications', tokenUmer)

// mapOrderDetail exposes order number as `id` (not `number`).
const alexOrderNums = new Set(
  (alexOrders.body?.orders || []).map((o) => o.id || o.number).filter(Boolean),
)
const umerOrderNums = new Set(
  (umerOrders.body?.orders || []).map((o) => o.id || o.number).filter(Boolean),
)

function noteOrders(payload) {
  return (payload?.notifications || [])
    .map((n) => {
      const data = n.data || {}
      return {
        orderNumber: data.orderNumber || null,
        orderAccessible: n.orderAccessible,
        title: n.title,
      }
    })
    .filter((n) => n.orderNumber)
}

const alexNoteRows = noteOrders(alexNotes.body)
const umerNoteRows = noteOrders(umerNotes.body)

const alexLeak = alexNoteRows.filter(
  (n) => n.orderAccessible === true && !alexOrderNums.has(n.orderNumber),
)
const umerLeak = umerNoteRows.filter(
  (n) => n.orderAccessible === true && !umerOrderNums.has(n.orderNumber),
)

const umerHasAlexOrderAccessible = umerNoteRows.some(
  (n) => n.orderNumber === 'RX-10496' && n.orderAccessible === true,
)
const umerStillSeesGhostRx10496 = umerNoteRows.some((n) => n.orderNumber === 'RX-10496')

const crossOrderAccess = []
for (const number of alexOrderNums) {
  const res = await api('GET', `/rider/orders/${encodeURIComponent(number)}`, tokenUmer)
  if (res.status !== 404) crossOrderAccess.push({ who: 'umer->alex', number, status: res.status })
}
for (const number of umerOrderNums) {
  if (alexOrderNums.has(number)) continue
  const res = await api('GET', `/rider/orders/${encodeURIComponent(number)}`, tokenAlex)
  if (res.status !== 404) crossOrderAccess.push({ who: 'alex->umer', number, status: res.status })
}

const pass =
  alexOrders.status === 200 &&
  umerOrders.status === 200 &&
  alexNotes.status === 200 &&
  umerNotes.status === 200 &&
  !umerHasAlexOrderAccessible &&
  !umerStillSeesGhostRx10496 &&
  alexLeak.length === 0 &&
  umerLeak.length === 0 &&
  crossOrderAccess.length === 0

console.log(
  JSON.stringify(
    {
      pass,
      alex: { id: alex.id, storeId: alex.storeId, orders: [...alexOrderNums], notes: alexNoteRows },
      umer: { id: umer.id, storeId: umer.storeId, orders: [...umerOrderNums], notes: umerNoteRows },
      checks: {
        umerCannotAccessibleSeeRx10496: !umerHasAlexOrderAccessible,
        umerGhostRx10496Hidden: !umerStillSeesGhostRx10496,
        noAccessibleLeaksAlex: alexLeak.length === 0,
        noAccessibleLeaksUmer: umerLeak.length === 0,
        crossOrderAccessBlocked: crossOrderAccess.length === 0,
        alexLeak,
        umerLeak,
        crossOrderAccess,
      },
    },
    null,
    2,
  ),
)

await prisma.$disconnect()
process.exit(pass ? 0 : 2)
