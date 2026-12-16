/**
 * Authenticated tracking workflow against live local API + DB.
 * Uses seeded accounts + SEED_* passwords from .env only.
 * Places one COD order for michael@City Pharmacy if no active delivery order exists.
 */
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
const passwords = {
  admin: env.SEED_ADMIN_PASSWORD || 'HeraAdmin!234',
  customer: env.SEED_CUSTOMER_PASSWORD || 'HeraCustomer!234',
  rider: env.SEED_RIDER_PASSWORD || 'Rider!234',
}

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

function log(step, ok, detail = {}) {
  console.log(JSON.stringify({ step, ok, ...detail }))
}

async function login(email, password) {
  const res = await api('POST', '/auth/login', { body: { email, password } })
  if (res.status !== 200 || !res.body?.token) {
    return { ok: false, status: res.status, message: res.body?.message || 'login failed', email }
  }
  return {
    ok: true,
    token: res.body.token,
    role: res.body.user?.role,
    email,
    userId: res.body.user?.id,
    name: res.body.user?.name,
  }
}

try {
  const health = await api('GET', '/health')
  log('health', health.status === 200 && health.body?.ok === true, { body: health.body })

  const admin = await login('ava@hera.care', passwords.admin)
  log('admin_login', admin.ok, { email: admin.email, role: admin.role, message: admin.message })

  const customer = await login('michael.johnson@email.com', passwords.customer)
  log('customer_login', customer.ok, { email: customer.email, message: customer.message })
  if (!admin.ok || !customer.ok) {
    process.exitCode = 2
    process.exit()
  }

  const alex = await prisma.rider.findFirst({
    where: {
      active: true,
      approvalStatus: 'approved',
      user: { email: 'alex.rider@hera.care' },
    },
    include: { user: { select: { email: true } }, store: { select: { id: true, code: true, name: true } } },
  })
  log('seed_rider_alex', Boolean(alex), {
    riderId: alex?.id,
    store: alex?.store?.code,
    active: alex?.active,
  })
  if (!alex) {
    process.exitCode = 2
    process.exit()
  }

  const rider = await login(alex.user.email, passwords.rider)
  log('rider_login', rider.ok, { email: rider.email, message: rider.message })
  if (!rider.ok) {
    process.exitCode = 2
    process.exit()
  }

  let order = await prisma.order.findFirst({
    where: {
      customerId: customer.userId,
      storeId: alex.storeId,
      deliveryType: { not: 'pickup' },
      status: { in: ['placed', 'preparing', 'out_for_delivery'] },
    },
    orderBy: { createdAt: 'desc' },
  })

  if (!order) {
    const product = await prisma.product.findFirst({
      where: {
        storeId: alex.storeId,
        published: true,
        held: false,
        onlineSale: true,
        rxRequired: false,
        stock: { gt: 0 },
      },
      orderBy: { updatedAt: 'desc' },
    })
    let address = await prisma.customerAddress.findFirst({
      where: { customerId: customer.userId },
      orderBy: { isDefault: 'desc' },
    })
    if (!address) {
      address = await prisma.customerAddress.create({
        data: {
          customerId: customer.userId,
          label: 'Home',
          line: '12 Seed Tracking Lane, Karachi',
          city: 'Karachi',
          phone: '+15550001111',
          recipientName: 'Michael Johnson',
          latitude: 24.8607,
          longitude: 67.0011,
          isDefault: true,
        },
      })
    }
    log('prepare_order_inputs', Boolean(product && address), {
      productId: product?.id,
      productName: product?.name,
      addressId: address?.id,
    })
    if (!product) {
      process.exitCode = 2
      process.exit()
    }

    const placed = await api('POST', '/orders', {
      token: customer.token,
      body: {
        storeId: alex.storeId,
        deliveryType: 'standard',
        addressId: address.id,
        addressLine: address.line,
        paymentLabel: 'Cash on Delivery',
        paymentStatus: 'unpaid',
        items: [{ productId: product.id, quantity: 1 }],
      },
    })
    log('place_cod_order', placed.status === 201, {
      status: placed.status,
      message: placed.body?.message,
      orderNumber: placed.body?.id,
    })
    if (placed.status !== 201) {
      process.exitCode = 2
      process.exit()
    }
    order = await prisma.order.findUnique({ where: { number: placed.body.id } })
  }

  log('suitable_order', Boolean(order), {
    number: order?.number,
    status: order?.status,
    storeId: order?.storeId,
    riderId: order?.riderId,
  })

  // 1) Admin assigns Alex
  const assign = await api('POST', `/admin/orders/${encodeURIComponent(order.number)}/assign-rider`, {
    token: admin.token,
    body: { riderId: alex.id },
  })
  const assignOk =
    assign.status === 200 ||
    (assign.status === 400 && /already assigned/i.test(String(assign.body?.message || '')))
  log('admin_assign_rider', assignOk, {
    status: assign.status,
    message: assign.body?.message,
  })

  // 2) Rider sees order
  const riderOrders = await api('GET', '/rider/orders', { token: rider.token })
  const seen = (riderOrders.body?.orders || []).some(
    (row) => row.number === order.number || row.id === order.number,
  )
  log('rider_sees_order', riderOrders.status === 200 && seen, {
    status: riderOrders.status,
    count: riderOrders.body?.orders?.length,
    seen,
  })

  // 3-4) GPS
  const lat = 24.8607
  const lng = 67.0011
  const ping = await api('POST', '/rider/location', {
    token: rider.token,
    body: { latitude: lat, longitude: lng },
  })
  log('rider_gps_post', ping.status === 200 || ping.status === 201, {
    status: ping.status,
    body: ping.body,
  })
  const saved = await prisma.rider.findUnique({
    where: { id: alex.id },
    select: { lastLat: true, lastLng: true, lastLocationAt: true },
  })
  const gpsSaved =
    saved &&
    Math.abs(Number(saved.lastLat) - lat) < 0.0001 &&
    Math.abs(Number(saved.lastLng) - lng) < 0.0001 &&
    saved.lastLocationAt != null
  log('rider_gps_saved_db', Boolean(gpsSaved), saved)

  // 5) Customer tracking
  const tracking = await api('GET', `/orders/${encodeURIComponent(order.number)}/tracking`, {
    token: customer.token,
  })
  const tr = tracking.body?.rider
  const trackingOk =
    tracking.status === 200 &&
    tracking.body?.assignmentStatus === 'assigned' &&
    tr?.id === alex.id &&
    tr?.freshness === 'fresh' &&
    tr?.latitude != null
  log('customer_tracking', trackingOk, {
    status: tracking.status,
    assignmentStatus: tracking.body?.assignmentStatus,
    orderStatus: tracking.body?.status,
    riderId: tr?.id,
    riderName: tr?.name,
    freshness: tr?.freshness,
    latitude: tr?.latitude,
    longitude: tr?.longitude,
    phone: tr?.phone,
  })

  // 6) Customer App display contract
  log('customer_app_ui_contract', trackingOk, {
    note: 'Track Order screen consumes these fields; RN UI not launched here',
    hasMapCoords: tr?.latitude != null && tr?.longitude != null,
    hasCallPhone: Boolean(tr?.phone),
  })

  // 7) Rider status change
  const beforeStatus = tracking.body?.status || order.status
  let statusRes
  if (beforeStatus === 'placed') {
    statusRes = await api('POST', `/rider/orders/${encodeURIComponent(order.number)}/confirm`, {
      token: rider.token,
      body: {},
    })
  } else if (beforeStatus === 'preparing') {
    statusRes = await api('POST', `/rider/orders/${encodeURIComponent(order.number)}/pickup`, {
      token: rider.token,
      body: {},
    })
  } else {
    statusRes = { status: 409, body: { message: `No transition attempted from ${beforeStatus}` } }
  }
  log('rider_status_change', statusRes.status >= 200 && statusRes.status < 300, {
    from: beforeStatus,
    http: statusRes.status,
    message: statusRes.body?.message,
    next: statusRes.body?.order?.status || statusRes.body?.status,
  })

  // 8) Timeline reflects
  const tracking2 = await api('GET', `/orders/${encodeURIComponent(order.number)}/tracking`, {
    token: customer.token,
  })
  const activities = tracking2.body?.activities || []
  const timelineOk =
    tracking2.status === 200 &&
    (tracking2.body?.status !== beforeStatus ||
      activities.some((a) => /confirm|prepar|picked|assigned|out for delivery/i.test(a.label)))
  log('customer_timeline_reflects', timelineOk, {
    status: tracking2.body?.status,
    recentActivities: activities.slice(-6).map((a) => a.label),
  })

  // 9) Call + chat linked to assigned rider
  const chatPost = await api('POST', `/orders/${encodeURIComponent(order.number)}/messages`, {
    token: customer.token,
    body: { body: 'Tracking E2E ping — please ignore' },
  })
  const callOk = tracking2.body?.rider?.id === alex.id && Boolean(tracking2.body?.rider?.phone)
  const chatOk = chatPost.status === 201 || chatPost.status === 200
  log('call_chat_link', callOk && chatOk, {
    riderId: tracking2.body?.rider?.id,
    phone: tracking2.body?.rider?.phone,
    chatStatus: chatPost.status,
    chatError: chatPost.body?.message,
  })
} catch (error) {
  console.error('E2E_FAILED', error instanceof Error ? error.message : error)
  process.exitCode = 1
} finally {
  await prisma.$disconnect()
}
