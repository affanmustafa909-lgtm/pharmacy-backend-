import { PrismaClient } from '@prisma/client'
import jwt from 'jsonwebtoken'
import { readFileSync } from 'node:fs'

const prisma = new PrismaClient()
const env = readFileSync(new URL('../.env', import.meta.url), 'utf8')
const secret = env.match(/^JWT_SECRET=(.+)$/m)[1].trim().replace(/^["']|["']$/g, '')
const alex = await prisma.rider.findFirst({ where: { name: 'Alex Rider' }, include: { user: true } })
const token = jwt.sign(
  { sub: alex.user.id, email: alex.user.email, name: alex.user.name, role: 'RIDER', storeId: null },
  secret,
  { expiresIn: '1h' },
)
const res = await fetch('http://127.0.0.1:4000/rider/orders?includeCompleted=1', {
  headers: { Authorization: `Bearer ${token}` },
})
const body = await res.json()
const first = (body.orders || [])[0]
console.log({ status: res.status, count: (body.orders || []).length, keys: first ? Object.keys(first) : [], sample: first })
await prisma.$disconnect()
