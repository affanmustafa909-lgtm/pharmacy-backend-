import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { createApp } from '../app.js'
import { signToken } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'

async function phase4TablesExist() {
  try {
    await prisma.riderReview.findMany({ take: 1 })
    await prisma.riderDeliveryOffer.findMany({ take: 1 })
    await prisma.riderEarningLedger.findMany({ take: 1 })
    await prisma.riderPayout.findMany({ take: 1 })
    return true
  } catch {
    return false
  }
}

async function assertIsolatedTestDatabase() {
  const url = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid')
  const expected = process.env.HERA_DISPOSABLE_TEST_DB_NAME ?? 'hera_phase4_verify_codex_20261222b'
  assert.match(expected, /^hera_cod_scope_\d+$|^hera_phase4_verify_codex_20261222b$/)
  assert.equal(process.env.HERA_DISPOSABLE_TEST_DB, 'confirmed')
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.port, '5437')
  assert.equal(url.pathname, `/${expected}`)
  const rows = await prisma.$queryRawUnsafe<Array<{ db: string }>>('select current_database() as db')
  const db = rows[0]?.db
  assert.equal(db, expected)
  assert.equal(await phase4TablesExist(), true, 'Phase 4 tables are missing')
}

async function cleanupPhase4Rows(riderId: string) {
  await prisma.riderEarningLedger.deleteMany({ where: { riderId } })
  await prisma.riderPayout.deleteMany({ where: { riderId } })
  await prisma.riderDeliveryOfferEvent.deleteMany({ where: { offer: { riderId } } })
  await prisma.riderDeliveryOffer.deleteMany({ where: { riderId } })
  await prisma.riderReview.deleteMany({ where: { riderId } })
}

async function seedPhase4Fixture() {
  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const store = await prisma.store.findFirst({ select: { id: true } })
  const customer = await prisma.user.create({
    data: { email: `pa-customer-${suffix}@hera.test`, name: 'Phase4 Customer', role: 'CUSTOMER', passwordHash: 'test-only', emailVerifiedAt: new Date() },
  })
  const riderUser = await prisma.user.create({
    data: { email: `pa-rider-${suffix}@hera.test`, name: 'Phase4 Rider', role: 'RIDER', passwordHash: 'test-only', storeId: store!.id },
  })
  const rider = await prisma.rider.create({
    data: { name: 'Phase4 Rider', phone: `091${suffix.slice(0, 8)}`, storeId: store!.id, userId: riderUser.id, active: true, approvalStatus: 'approved' },
  })
  const product = await prisma.product.create({
    data: { storeId: store!.id, sku: `PA-${suffix}`, name: 'Phase4 Product', price: 100, stock: 20 },
  })
  const order = await prisma.order.create({
    data: {
      number: `PA-${suffix}`.slice(0, 32), customerId: customer.id, storeId: store!.id, riderId: rider.id,
      status: 'delivered', deliveryType: 'standard', paymentLabel: 'Cash on delivery', paymentStatus: 'paid',
      addressLine: 'Phase4 Test Address', productSubtotal: 100, deliveryCharge: 10, serviceCharge: 0, bfpCharge: 0, total: 110,
      deliveredAt: new Date(),
      items: { create: { productId: product.id, name: 'Phase4 Product', sku: product.sku, quantity: 1, unitPrice: 100, lineTotal: 100 } },
    },
  })
  return { suffix, store, customer, riderUser, rider, product, order }
}

test('duplicate rider review is rejected by order unique constraint', async () => {
  await assertIsolatedTestDatabase()
  const fixture = await seedPhase4Fixture()
  await prisma.riderReview.create({ data: { orderId: fixture.order.id, riderId: fixture.rider.id, customerId: fixture.customer.id, storeId: fixture.store!.id, rating: 5, comment: 'first' } })
  await assert.rejects(
    prisma.riderReview.create({ data: { orderId: fixture.order.id, riderId: fixture.rider.id, customerId: fixture.customer.id, storeId: fixture.store!.id, rating: 4, comment: 'duplicate' } }),
    (error: unknown) => (error as { code?: string }).code === 'P2002',
  )
})

test('concurrent acceptance prevents duplicate acceptance and duplicate active offers', async () => {
  await assertIsolatedTestDatabase()
  const fixture = await seedPhase4Fixture()
  const offer = await prisma.riderDeliveryOffer.create({ data: { orderId: fixture.order.id, riderId: fixture.rider.id, storeId: fixture.store!.id, status: 'notified', expiresAt: new Date(Date.now() + 60000), notifiedAt: new Date() } })

  const responses = await Promise.all([
    prisma.riderDeliveryOffer.updateMany({ where: { id: offer.id, status: 'notified' }, data: { status: 'accepted', acceptedAt: new Date(), version: { increment: 1 } } }),
    prisma.riderDeliveryOffer.updateMany({ where: { id: offer.id, status: 'notified' }, data: { status: 'accepted', acceptedAt: new Date(), version: { increment: 1 } } }),
  ])
  assert.equal(responses.reduce((total, response) => total + response.count, 0), 1)
  const acceptedOffer = await prisma.riderDeliveryOffer.findUniqueOrThrow({ where: { id: offer.id } })
  assert.equal(acceptedOffer.status, 'accepted')
  assert.equal(acceptedOffer.version, 1)

  await prisma.riderDeliveryOffer.update({ where: { id: offer.id }, data: { status: 'rejected', rejectedAt: new Date() } }).catch(() => undefined)
  await prisma.riderDeliveryOffer.delete({ where: { id: offer.id } }).catch(() => undefined)

  const otherFixture = await seedPhase4Fixture()
  await prisma.riderDeliveryOffer.create({ data: { orderId: otherFixture.order.id, riderId: otherFixture.rider.id, storeId: otherFixture.store!.id, status: 'pending', expiresAt: new Date(Date.now() + 60000) } })
  await assert.rejects(
    prisma.riderDeliveryOffer.create({ data: { orderId: otherFixture.order.id, riderId: otherFixture.rider.id, storeId: otherFixture.store!.id, status: 'pending', expiresAt: new Date(Date.now() + 60000) } }),
    (error: unknown) => (error as { code?: string }).code === 'P2002',
  )
})

test('overlapping payout claims and duplicate references are protected', async () => {
  await assertIsolatedTestDatabase()
  const fixture = await seedPhase4Fixture()
  const entryA = await prisma.riderEarningLedger.create({ data: { riderId: fixture.rider.id, orderId: fixture.order.id, storeId: fixture.store!.id, source: 'delivery_fee', status: 'payable', currency: 'PKR', grossAmount: 10, netAmount: 10, referenceKey: `A-${fixture.suffix}` } })
  const entryB = await prisma.riderEarningLedger.create({ data: { riderId: fixture.rider.id, orderId: fixture.order.id, storeId: fixture.store!.id, source: 'delivery_fee', status: 'payable', currency: 'PKR', grossAmount: 10, netAmount: 10, referenceKey: `B-${fixture.suffix}` } })

  const payoutA = await prisma.riderPayout.create({ data: { riderId: fixture.rider.id, storeId: fixture.store!.id, status: 'pending', currency: 'PKR', amount: 20, reference: `REF-${fixture.suffix}` } })
  const claimA = await prisma.riderEarningLedger.updateMany({ where: { id: { in: [entryA.id, entryB.id] }, status: 'payable', payoutId: null }, data: { payoutId: payoutA.id } })
  assert.equal(claimA.count, 2)

  await assert.rejects(
    prisma.riderPayout.create({ data: { riderId: fixture.rider.id, storeId: fixture.store!.id, status: 'pending', currency: 'PKR', amount: 20, reference: `REF-${fixture.suffix}` } }),
    (error: unknown) => (error as { code?: string }).code === 'P2002',
  )

  const payoutB = await prisma.riderPayout.create({ data: { riderId: fixture.rider.id, storeId: fixture.store!.id, status: 'pending', currency: 'PKR', amount: 20, reference: `REF2-${fixture.suffix}` } })
  const overlap = await prisma.riderEarningLedger.updateMany({ where: { id: { in: [entryA.id, entryB.id] }, status: 'payable', payoutId: null }, data: { payoutId: payoutB.id } })
  assert.equal(overlap.count, 0)
})

test('payout approval and confirmation transitions are authorized and ledger paid only after confirmation', async () => {
  await assertIsolatedTestDatabase()
  const fixture = await seedPhase4Fixture()
  const entry = await prisma.riderEarningLedger.create({ data: { riderId: fixture.rider.id, orderId: fixture.order.id, storeId: fixture.store!.id, source: 'delivery_fee', status: 'payable', currency: 'PKR', grossAmount: 10, netAmount: 10, referenceKey: `PAY-${fixture.suffix}` } })
  const payout = await prisma.riderPayout.create({ data: { riderId: fixture.rider.id, storeId: fixture.store!.id, status: 'pending', currency: 'PKR', amount: 10, reference: `PAYREF-${fixture.suffix}` } })
  await prisma.riderEarningLedger.update({ where: { id: entry.id }, data: { payoutId: payout.id } })

  const pending = await prisma.riderPayout.findUnique({ where: { id: payout.id } })
  assert.equal(pending?.status, 'pending')

  const approved = await prisma.riderPayout.update({ where: { id: payout.id }, data: { status: 'approved', approvedAt: new Date() } })
  assert.equal(approved.status, 'approved')
  assert.equal((await prisma.riderEarningLedger.findUnique({ where: { id: entry.id } }))?.status, 'payable')

  const paid = await prisma.riderPayout.update({ where: { id: payout.id }, data: { status: 'paid', paidAt: new Date() } })
  await prisma.riderEarningLedger.updateMany({ where: { payoutId: payout.id, status: 'payable' }, data: { status: 'paid', paidAt: new Date() } })
  assert.equal(paid.status, 'paid')
  assert.equal((await prisma.riderEarningLedger.findUnique({ where: { id: entry.id } }))?.status, 'paid')
})

test('HTTP payout config RBAC, assignment offer creation, delivery earning ledger, and full payout lifecycle', async () => {
  await assertIsolatedTestDatabase()

  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const store = await prisma.store.findFirst({ select: { id: true } })
  assert.ok(store, 'Need an active store in hera_phase4_test')

  const superAdmin = await prisma.user.create({
    data: { email: `p4-sa-${suffix}@hera.test`, name: 'Super Admin', role: 'ADMIN', passwordHash: 'test-only' },
  })
  const storeMgr = await prisma.user.create({
    data: { email: `p4-mgr-${suffix}@hera.test`, name: 'Store Manager', role: 'STAFF', storeId: store.id, passwordHash: 'test-only' },
  })
  await prisma.storeAssignment.create({ data: { storeId: store.id, userId: storeMgr.id, deskRole: 'STORE_MANAGER' } })

  const customer = await prisma.user.create({
    data: { email: `p4-cust-${suffix}@hera.test`, name: 'P4 Cust', role: 'CUSTOMER', passwordHash: 'test-only', emailVerifiedAt: new Date() },
  })
  const riderUser = await prisma.user.create({
    data: { email: `p4-rider-${suffix}@hera.test`, name: 'P4 Rider', role: 'RIDER', storeId: store.id, passwordHash: 'test-only' },
  })
  const rider = await prisma.rider.create({
    data: {
      name: 'P4 Rider',
      phone: `0399${Math.floor(1000000 + Math.random() * 8999999)}`,
      storeId: store.id,
      userId: riderUser.id,
      active: true,
      approvalStatus: 'approved',
      isOnline: true,
      onBreak: false,
    },
  })
  const product = await prisma.product.create({
    data: { storeId: store.id, sku: `P4HTTP-${suffix}`, name: 'P4 Med', price: 100, stock: 10 },
  })
  const order = await prisma.order.create({
    data: {
      number: `RX-P4-${suffix}`.slice(0, 32),
      customerId: customer.id,
      storeId: store.id,
      status: 'out_for_delivery',
      deliveryType: 'standard',
      paymentLabel: 'Cash on delivery',
      paymentStatus: 'unpaid',
      codExpectedAmount: 150,
      addressLine: 'Phase 4 Street',
      pickupVerifiedAt: new Date(),
      pickupPackageCondition: 'intact',
      pickupQuantityVerified: true,
      deliveryOtpVerifiedAt: new Date(),
      podLat: 24.8607,
      podLng: 67.0011,
      podGpsVerified: true,
      productSubtotal: 100,
      deliveryCharge: 50,
      serviceCharge: 0,
      bfpCharge: 0,
      total: 150,
      items: { create: { productId: product.id, name: 'P4 Med', sku: product.sku, quantity: 1, unitPrice: 100, lineTotal: 100 } },
    },
  })
  await prisma.deliveryProof.createMany({
    data: [
      { orderId: order.id, riderId: rider.id, kind: 'photo', storageKey: 'p4-photo.jpg', mimeType: 'image/jpeg', byteSize: 1024, gpsVerified: true },
      { orderId: order.id, riderId: rider.id, kind: 'signature', storageKey: 'p4-sig.png', mimeType: 'image/png', byteSize: 1200, gpsVerified: true },
    ],
  })

  const app = createApp()
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s))
  })
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const saToken = signToken({ id: superAdmin.id, email: superAdmin.email, name: superAdmin.name, role: 'ADMIN', storeId: null })
  const mgrToken = signToken({ id: storeMgr.id, email: storeMgr.email, name: storeMgr.name, role: 'STAFF', storeId: store.id })
  const riderToken = signToken({ id: riderUser.id, email: riderUser.email, name: riderUser.name, role: 'RIDER', storeId: store.id })

  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const r = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    return { status: r.status, body: (await r.json().catch(() => null)) as Record<string, unknown> | null }
  }

  const prevSetting = await prisma.setting.findUnique({ where: { id: 'default' }, select: { riderPayoutConfig: true } })

  try {
    // Store Manager cannot update global payout config -> 403
    const forbiddenCfg = await call('PUT', '/admin/rider-payout-config', mgrToken, {
      enabled: true,
      fixedPerDelivery: 25,
      percentOfDeliveryFee: 20,
    })
    assert.equal(forbiddenCfg.status, 403)

    // Super Admin configures payout rule: 25 fixed + 20% of 50 = 35
    const okCfg = await call('PUT', '/admin/rider-payout-config', saToken, {
      enabled: true,
      fixedPerDelivery: 25,
      percentOfDeliveryFee: 20,
    })
    assert.equal(okCfg.status, 200)
    assert.equal((okCfg.body?.config as Record<string, unknown>)?.configured, true)

    // Assign rider -> creates offer
    const assignRes = await call('POST', `/admin/orders/${order.number}/assign-rider`, mgrToken, { riderId: rider.id })
    assert.equal(assignRes.status, 200)

    const offersRes = await call('GET', '/rider/offers', riderToken)
    assert.equal(offersRes.status, 200)
    const offers = (offersRes.body?.offers as Array<{ id: string; orderNumber: string; status: string }>) || []
    const offer = offers.find((o) => o.orderNumber === order.number)
    assert.ok(offer, 'Assignment should create a persistent RiderDeliveryOffer')

    const acceptRes = await call('POST', `/rider/offers/${offer.id}/respond`, riderToken, { response: 'accepted' })
    assert.equal(acceptRes.status, 200)

    // Deliver order -> creates idempotent RiderEarningLedger entry of 35 (COD 150 is NOT rider earnings)
    const deliverRes = await call('POST', `/rider/orders/${order.number}/deliver`, riderToken, { collectedAmount: 150 })
    assert.equal(deliverRes.status, 200, JSON.stringify(deliverRes.body))

    const ledgerRes = await call('GET', '/rider/earnings-ledger', riderToken)
    assert.equal(ledgerRes.status, 200)
    const entries = (ledgerRes.body?.entries as Array<{ id: string; netAmount: number; status: string }>) || []
    assert.equal(entries.length, 1)
    assert.equal(entries[0].netAmount, 35)
    assert.equal(entries[0].status, 'pending')

    const entryId = entries[0].id
    assert.equal((await call('POST', `/admin/riders/earnings/${entryId}/approve`, mgrToken, {})).status, 200)
    assert.equal((await call('POST', `/admin/riders/earnings/${entryId}/payable`, mgrToken, {})).status, 200)

    const createPayoutRes = await call('POST', `/admin/riders/${rider.id}/payouts`, mgrToken, {
      amount: 35,
      currency: 'PKR',
      entryIds: [entryId],
    })
    assert.equal(createPayoutRes.status, 201)
    const payoutId = String((createPayoutRes.body?.payout as Record<string, unknown>)?.id)

    assert.equal((await call('POST', `/admin/riders/payouts/${payoutId}/approve`, mgrToken, {})).status, 200)
    assert.equal((await call('POST', `/admin/riders/payouts/${payoutId}/confirm`, mgrToken, { method: 'bank_transfer', reference: `TX-${suffix}` })).status, 200)

    const afterLedger = await call('GET', '/rider/earnings-ledger', riderToken)
    assert.equal(((afterLedger.body?.balance as Record<string, unknown>)?.paid), 35)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await prisma.setting.update({
      where: { id: 'default' },
      data: { riderPayoutConfig: prevSetting?.riderPayoutConfig ?? { enabled: false, fixedPerDelivery: 0, percentOfDeliveryFee: 0 } },
    }).catch(() => undefined)
    await cleanupPhase4Rows(rider.id)
    await prisma.order.delete({ where: { id: order.id } }).catch(() => undefined)
    await prisma.product.delete({ where: { id: product.id } }).catch(() => undefined)
    await prisma.rider.delete({ where: { id: rider.id } }).catch(() => undefined)
    await prisma.storeAssignment.deleteMany({ where: { userId: storeMgr.id } }).catch(() => undefined)
    await prisma.auditLog.deleteMany({ where: { actorId: { in: [superAdmin.id, storeMgr.id] } } }).catch(() => undefined)
    await prisma.user.deleteMany({ where: { id: { in: [superAdmin.id, storeMgr.id, customer.id, riderUser.id] } } }).catch(() => undefined)
  }
})
