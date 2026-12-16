import { PrismaClient } from '@prisma/client'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '..')
const envText = readFileSync(resolve(ROOT, '.env'), 'utf8')
const env = Object.fromEntries(
  envText
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith('#') && line.includes('='))
    .map((line) => {
      const i = line.indexOf('=')
      return [line.slice(0, i).trim(), line.slice(i + 1).trim()]
    }),
)
const API = `http://127.0.0.1:${env.PORT || 4000}`
const prisma = new PrismaClient()
const password = env.SEED_CUSTOMER_PASSWORD || 'HeraCustomer!234'

async function api(method, path, { token, body } = {}) {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = { raw: text }
  }
  return { status: res.status, body: json }
}

try {
  const login = await api('POST', '/auth/login', {
    body: { email: 'michael.johnson@email.com', password },
  })
  if (!login.body?.token) {
    console.log(JSON.stringify({ ok: false, step: 'login', status: login.status, body: login.body }))
    process.exit(1)
  }
  const token = login.body.token

  const store = await prisma.store.findFirst({ where: { code: 'ALI' }, select: { id: true, name: true } })
  const product = await prisma.product.findFirst({
    where: { storeId: store.id, active: true, stock: { gt: 0 } },
    select: { id: true, name: true, stock: true },
  })
  const address = await prisma.customerAddress.findFirst({
    where: { customerId: login.body.user.id },
    orderBy: { updatedAt: 'desc' },
  })

  console.log(
    JSON.stringify({
      store,
      product: product ? { id: product.id, name: product.name, stock: product.stock } : null,
      address: address
        ? { id: address.id, line: address.line1 || address.addressLine || address.label }
        : null,
      addressKeys: address ? Object.keys(address) : [],
    }),
  )

  if (!store || !product) {
    process.exit(2)
  }

  const addressPayload = address
    ? { addressId: address.id }
    : {
        addressLine: '12 Seed Tracking Lane, Karachi',
        recipientName: 'Michael Johnson',
        recipientPhone: '+10000000000',
      }

  const quote = await api('POST', '/orders/quote', {
    token,
    body: {
      storeId: store.id,
      deliveryType: 'standard',
      items: [{ productId: product.id, quantity: 1 }],
      ...addressPayload,
    },
  })
  console.log(JSON.stringify({ step: 'quote', status: quote.status, message: quote.body?.message, total: quote.body?.total }))

  const placed = await api('POST', '/orders', {
    token,
    body: {
      storeId: store.id,
      deliveryType: 'standard',
      items: [{ productId: product.id, quantity: 1 }],
      paymentLabel: 'Cash on Delivery',
      paymentStatus: 'unpaid',
      ...addressPayload,
      addressLine: addressPayload.addressLine || quote.body?.addressLine || '12 Seed Tracking Lane, Karachi',
    },
  })
  console.log(
    JSON.stringify({
      step: 'place',
      status: placed.status,
      message: placed.body?.message,
      orderNumber: placed.body?.id || placed.body?.number || placed.body?.orders?.[0]?.id,
      bodyKeys: placed.body ? Object.keys(placed.body) : [],
    }),
  )
} finally {
  await prisma.$disconnect()
}
