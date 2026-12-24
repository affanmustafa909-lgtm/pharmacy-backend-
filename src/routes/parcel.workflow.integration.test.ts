import assert from 'node:assert/strict'
import test from 'node:test'
import type { AddressInfo } from 'node:net'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { createApp } from '../app.js'
import { prisma } from '../lib/prisma.js'
import { hashPassword, signToken } from '../lib/auth.js'
import { loadRiderTestClient } from '../testSupport/riderClient.js'

test('network pickup, handover, partial delivery and pharmacy return', async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid')
  assert.equal(process.env.HERA_DISPOSABLE_TEST_DB, 'confirmed')
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.port, process.env.HERA_DISPOSABLE_TEST_PORT ?? '5437')
  assert.notEqual(url.port, '5436')
  assert.match(url.pathname, /^\/hera_marketplace_test_[0-9]+$/)
  const [identity] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`
  assert.equal(url.pathname, '/' + identity.name)
  process.env.DELIVERY_OTP_REQUIRED = '0'
  process.env.DELIVERY_PROOF_REQUIRED = '0'
  process.env.DELIVERY_SIGNATURE_REQUIRED = '0'
  process.env.DELIVERY_GPS_REQUIRED = '0'
  const suffix = Date.now().toString(36)
  const riderPassword = 'Local-test-rider-123!'
  const riderPasswordHash = await hashPassword(riderPassword)
  const makeUser = (role: 'ADMIN' | 'RIDER' | 'CUSTOMER', label: string) => prisma.user.create({
    data: { email: `${label}.${suffix}@example.invalid`, name: `${label}-${suffix}`, role,
      passwordHash: role === 'RIDER' ? riderPasswordHash : 'test-only', emailVerifiedAt: new Date() },
  })
  const admin = await makeUser('ADMIN', 'admin')
  const customer = await makeUser('CUSTOMER', 'customer')
  const first = await makeUser('RIDER', 'first')
  const second = await makeUser('RIDER', 'second')
  const stores = await Promise.all(['A', 'B'].map((label) => prisma.store.create({
    data: { code: `${label}${suffix}`, name: label, address: 'Test address', openUntil: '23:59' },
  })))
  const riders = await Promise.all([first, second].map((user) => prisma.rider.create({
    data: { userId: user.id, storeId: stores[0]!.id, name: user.name, active: true,
      approvalStatus: 'approved', isOnline: true, onBreak: false },
  })))
  const group = await prisma.checkoutGroup.create({ data: {
    customerId: customer.id, idempotencyKey: suffix, deliveryType: 'express', paymentLabel: 'Cash on delivery',
  } })
  const products = await Promise.all(stores.map((store, i) => prisma.product.create({
    data: { storeId: store.id, sku: `sku-${suffix}-${i}`, name: 'Test medicine', price: 100, stock: 10 },
  })))
  const orders = await Promise.all(stores.map((store, i) => prisma.order.create({
    data: { number: `PAR-${suffix}-${i}`, customerId: customer.id, storeId: store.id,
      checkoutGroupId: group.id, status: 'preparing', paymentStatus: 'unpaid', codExpectedAmount: 100,
      deliveryType: 'express', paymentLabel: 'Cash on delivery', addressLine: 'Test address',
      productSubtotal: 100, deliveryCharge: 0, serviceCharge: 0, bfpCharge: 0, total: 100,
      items: { create: { productId: products[i]!.id, name: 'Test medicine',
        sku: products[i]!.sku, unitPrice: 100, quantity: 1, lineTotal: 100 } },
    },
  })))
  const token = (user: typeof admin) => signToken({
    id: user.id, email: user.email, name: user.name, role: user.role, storeId: null,
  })
  const server = createApp().listen(0, '127.0.0.1')
  await new Promise<void>((resolve) => server.once('listening', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const call = async (user: typeof admin, path: string, body?: unknown) => {
    const response = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { Authorization: `Bearer ${token(user)}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() as any }
  }
  try {
    const historicalInFlight = await prisma.order.findMany({
      where: { status: 'out_for_delivery', riderId: { not: null } },
      select: { id: true, number: true, riderId: true, pickupVerifiedAt: true },
    })
    const legacyParcels = await prisma.deliveryParcel.findMany({
      where: { orderId: { in: historicalInFlight.map(row => row.id) } },
      select: { orderId: true, state: true, currentRiderId: true, pickedUpAt: true, events: { select: { kind: true } } },
    })
    assert.equal(legacyParcels.length, historicalInFlight.length)
    for (const order of historicalInFlight) {
      const parcel = legacyParcels.find(row => row.orderId === order.id)
      assert.ok(parcel, `missing historical parcel for ${order.number}`)
      assert.equal(parcel.state, 'assigned_unverified')
      assert.equal(parcel.currentRiderId, null)
      assert.equal(parcel.pickedUpAt, null)
      assert.deepEqual(parcel.events, [])
    }

    const mobileFirst = loadRiderTestClient(base)
    const mobileSecond = loadRiderTestClient(base)
    await mobileFirst.loginRider(first.email, riderPassword, false)
    await mobileSecond.loginRider(second.email, riderPassword, false)

    for (const [i, order] of orders.entries()) {
      const assignment = await call(admin, `/admin/orders/${order.number}/assign-rider`, { riderId: riders[0]!.id })
      assert.equal(assignment.status, 200)
      const mobileVerified = await mobileFirst.verifyRiderPickup(order.number, `PKG-${order.number}`, {
        itemQuantities: [{ sku: products[i]!.sku, actualQuantity: 1 }],
      })
      assert.equal(mobileVerified.ok, true)
      const verified = await call(first, `/rider/orders/${order.number}/verify-pickup`, {
        code: `PKG-${order.number}`, itemQuantities: [{ sku: products[i]!.sku, actualQuantity: 1 }],
      })
      assert.equal(verified.status, 200, JSON.stringify(verified.body))
      const [mobilePickup, directPickup] = await Promise.allSettled([
        mobileFirst.pickupRiderOrder(order.number),
        call(first, `/rider/orders/${order.number}/pickup`, {}),
      ])
      const mobileStatus = mobilePickup.status === 'fulfilled' ? 200 : (mobilePickup.reason as { status: number }).status
      assert.equal(directPickup.status, 'fulfilled')
      if (directPickup.status === 'fulfilled') assert.deepEqual([mobileStatus, directPickup.value.status].sort(), [200, 409])
    }
    const riderOrders = await call(first, '/rider/orders?includeCompleted=1')
    assert.ok(orders.every((order) => riderOrders.body.orders.some((row: { id: string }) => row.id === order.number)))
    const mobileOrders = await mobileFirst.loadRiderOrders()
    assert.ok(orders.every(order => mobileOrders.some(row => row.number === order.number)))
    assert.equal((await mobileFirst.loadRiderOrder(orders[0]!.number)).parcelCustody?.state, 'in_transit')
    const related = await call(first, `/rider/orders/${orders[0]!.number}`)
    assert.equal(related.body.relatedOrders.length, 2)
    assert.equal(related.body.parcelCustody.state, 'in_transit')
    assert.equal(related.body.parcelCustody.currentRider.id, riders[0]!.id)
    assert.equal(related.body.parcelCustody.history[0].kind, 'pickup')
    const firstOrder = orders[0]!
    const declined = await call(first, `/rider/orders/${firstOrder.number}/handover`, {
      toRiderId: riders[1]!.id, reason: 'Initial route change',
    })
    assert.equal(declined.status, 201)
    const declinedId = declined.body.handover.id as string
    assert.equal((await call(second, `/rider/handovers/${declinedId}/cancel`, {})).body.handover.status, 'rejected')
    assert.equal((await call(second, `/rider/handovers/${declinedId}/accept`, {})).status, 409)
    const cancelled = await call(first, `/rider/orders/${firstOrder.number}/handover`, {
      toRiderId: riders[1]!.id, reason: 'Temporary route change',
    })
    assert.equal(cancelled.status, 201)
    assert.equal((await call(first, `/rider/handovers/${cancelled.body.handover.id}/cancel`, {})).body.handover.status, 'cancelled')
    const transfer = await call(first, `/rider/orders/${firstOrder.number}/handover`, {
      toRiderId: riders[1]!.id, reason: 'Route change',
    })
    assert.equal(transfer.status, 201)
    const id = transfer.body.handover.id as string
    const mobileRepeated = await mobileFirst.requestHandover(firstOrder.number, riders[1]!.id, 'Route change')
    assert.equal(mobileRepeated.handover.id, id)
    const outgoingList = await call(first, '/rider/handovers')
    const incomingList = await call(second, '/rider/handovers')
    const outgoingRow = outgoingList.body.handovers.find((row: { id: string }) => row.id === id)
    const incomingRow = incomingList.body.handovers.find((row: { id: string }) => row.id === id)
    assert.equal(outgoingRow.direction, 'outgoing')
    assert.equal(incomingRow.direction, 'incoming')
    assert.equal(outgoingRow.parcel.order.store.name, stores[0]!.name)
    assert.equal(outgoingRow.parcel.currentRider.id, riders[0]!.id)
    assert.ok(outgoingRow.fromConfirmedAt)
    assert.equal(incomingRow.canAccept, true)
    const repeated = await call(first, `/rider/orders/${firstOrder.number}/handover`, {
      toRiderId: riders[1]!.id, reason: 'Route change',
    })
    assert.equal(repeated.body.handover.id, id)
    assert.equal((await call(first, `/rider/handovers/${id}/accept`, {})).status, 404)
    const [, accepted] = await Promise.all([
      mobileSecond.acceptHandover(id),
      call(second, `/rider/handovers/${id}/accept`, {}),
    ])
    assert.equal(accepted.status, 200)
    assert.equal((await mobileSecond.loadRiderOrder(firstOrder.number)).parcelCustody?.state, 'in_transit')
    assert.equal(await prisma.parcelCustodyEvent.count({ where: { kind: 'handover_completed', parcel: { orderId: firstOrder.id } } }), 1)
    process.env.DELIVERY_PROOF_REQUIRED = '1'
    assert.equal((await call(second, `/rider/orders/${firstOrder.number}/deliver`, { collectedAmount: 100 })).status, 400)
    const photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')
    const upload = async (bytes: Uint8Array) => {
      const pod = new FormData()
      pod.append('kind', 'photo')
      pod.append('photo', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), 'delivery.png')
      const response = await fetch(`${base}/rider/orders/${firstOrder.number}/proof`, {
        method: 'POST', headers: { Authorization: `Bearer ${token(second)}` }, body: pod,
      })
      return { status: response.status, body: await response.json() as any }
    }
    assert.equal((await upload(new Uint8Array([1, 2, 3]))).status, 400)
    const uploads = await Promise.all([upload(photo), upload(photo)])
    assert.ok(uploads.every((result) => result.status === 201))
    assert.equal(uploads[0]!.body.proof.id, uploads[1]!.body.proof.id)
    const delivered = await mobileSecond.deliverRiderOrder(firstOrder.number, { collectedAmount: 100 })
    assert.equal(delivered.number, firstOrder.number)
    const tracking = await call(customer, `/orders/${firstOrder.number}/tracking`)
    assert.equal(tracking.status, 200)
    assert.equal(tracking.body.marketplace.progress.status, 'partially_delivered')
    assert.equal(tracking.body.rider.phone, undefined)
    assert.equal(tracking.body.rider.id, undefined)
    assert.equal(tracking.body.rider.latitude, null)
    const history = await call(admin, `/admin/orders/${firstOrder.number}/parcel-custody`)
    assert.equal(history.body.parcel.state, 'delivered')
    assert.equal(history.body.parcel.handovers.find((row: { id: string }) => row.id === id).status, 'completed')
    const remaining = await prisma.order.findUniqueOrThrow({ where: { id: orders[1]!.id } })
    assert.equal(remaining.status, 'out_for_delivery')
    assert.equal(remaining.riderId, riders[0]!.id)
    // Run the real Rider screen against this authenticated local API.
    const riderRoot = fileURLToPath(new URL('../../../Rider-App/', import.meta.url))
    const runFile = promisify(execFile)
    try {
      // Screen reads must precede the handover test, which changes parcel ownership.
      for (const testPath of ['__tests__/RiderScreens.integration.test.tsx', '__tests__/HandoversScreen.test.tsx']) {
        await runFile(process.execPath, [
          'node_modules/jest/bin/jest.js', '--runInBand', '--no-cache', '--runTestsByPath', testPath,
        ], {
          cwd: riderRoot, timeout: 180000, maxBuffer: 4 * 1024 * 1024,
          env: { ...process.env, HERA_RIDER_TEST_API_BASE: base,
            HERA_RIDER_TEST_ORDER: orders[1]!.number, HERA_RIDER_TEST_PASSWORD: riderPassword,
            HERA_RIDER_TEST_SENDER_EMAIL: first.email, HERA_RIDER_TEST_RECEIVER_EMAIL: second.email,
            HERA_RIDER_TEST_RECEIVER_NAME: riders[1]!.name },
        })
      }
    } catch (error) {
      const failure = error as { stderr?: string; message?: string }
      throw new Error('Rider screen integration failed: ' +
        (failure.stderr || failure.message || 'unknown error').replaceAll(riderPassword, '[redacted]').slice(-4000))
    }
    const restore = await mobileSecond.requestHandover(orders[1]!.number, riders[0]!.id, 'Return custody for test')
    await mobileFirst.acceptHandover(restore.handover.id)
    const form = new FormData()
    form.append('reason', 'customer_unavailable')
    form.append('photo', new Blob([new Uint8Array(photo)], { type: 'image/png' }), 'evidence.png')
    const failed = await fetch(`${base}/rider/orders/${orders[1]!.number}/fail-delivery`, {
      method: 'POST', headers: { Authorization: `Bearer ${token(first)}` }, body: form,
    })
    assert.equal(failed.status, 200, await failed.text())
    assert.equal((await mobileFirst.initiateReturnToPharmacy(orders[1]!.number, 'Return to pharmacy')).ok, true)
    assert.equal((await call(admin, `/admin/orders/${orders[1]!.number}/confirm-return`, { condition: 'intact', restock: true })).status, 200)
    assert.equal((await prisma.deliveryParcel.findUniqueOrThrow({ where: { orderId: orders[1]!.id } })).state, 'returned')
    assert.equal((await prisma.product.findUniqueOrThrow({ where: { id: products[1]!.id } })).stock, 11)
    process.env.RIDER_MAX_ACTIVE_ORDERS = '1'
    const pending = await Promise.all(stores.map((store, i) => prisma.order.create({ data: {
      number: `CAP-${suffix}-${i}`, customerId: customer.id, storeId: store.id, status: 'placed',
      paymentStatus: 'unpaid', deliveryType: 'express', paymentLabel: 'Cash on delivery',
      productSubtotal: 100, deliveryCharge: 0, serviceCharge: 0, bfpCharge: 0, total: 100,
    } })))
    const assignments = await Promise.all(pending.map((order) =>
      call(admin, `/admin/orders/${order.number}/assign-rider`, { riderId: riders[0]!.id })))
    assert.deepEqual(assignments.map((result) => result.status).sort(), [200, 409])
    const assigned = pending[assignments.findIndex((result) => result.status === 200)]!
    assert.equal((await call(admin, `/admin/orders/${assigned.number}/assign-rider`, { riderId: riders[1]!.id })).status, 200)

    const legacyOrder = await prisma.order.create({ data: {
      number: `LEG-${suffix}`, customerId: customer.id, storeId: stores[0]!.id,
      status: 'out_for_delivery', riderId: riders[0]!.id, paymentStatus: 'unpaid', codExpectedAmount: 100,
      deliveryType: 'express', paymentLabel: 'Cash on delivery', addressLine: 'Test address',
      productSubtotal: 100, deliveryCharge: 0, serviceCharge: 0, bfpCharge: 0, total: 100,
      items: { create: { productId: products[0]!.id, name: 'Legacy recovery medicine',
        sku: products[0]!.sku, unitPrice: 100, quantity: 1, lineTotal: 100 } },
    } })
    await prisma.deliveryParcel.create({ data: {
      orderId: legacyOrder.id, state: 'assigned_unverified', currentRiderId: null,
    } })
    process.env.DELIVERY_PROOF_REQUIRED = '0'
    const legacyDetail = await call(first, `/rider/orders/${legacyOrder.number}`)
    assert.equal(legacyDetail.status, 200)
    assert.equal(legacyDetail.body.nextAction, 'pickup')
    assert.equal(legacyDetail.body.parcelCustody.state, 'assigned_unverified')
    const legacyPackage = `PKG-${legacyOrder.number}`
    const quantities = [{ sku: products[0]!.sku, actualQuantity: 1 }]
    assert.equal((await call(second, `/rider/orders/${legacyOrder.number}/verify-pickup`, {
      code: legacyPackage, itemQuantities: quantities,
    })).status, 404)
    assert.equal((await call(second, `/rider/orders/${legacyOrder.number}/pickup`, {})).status, 404)
    assert.equal((await call(first, `/rider/orders/${legacyOrder.number}/pickup`, {})).status, 409)
    assert.equal((await call(first, `/rider/orders/${legacyOrder.number}/deliver`, { collectedAmount: 100 })).status, 409)
    assert.equal((await call(first, `/rider/orders/${legacyOrder.number}/verify-pickup`, {
      code: legacyPackage, itemQuantities: quantities,
    })).status, 200)
    assert.equal((await call(first, `/rider/orders/${legacyOrder.number}/deliver`, { collectedAmount: 100 })).status, 409)
    assert.equal((await call(first, `/rider/orders/${legacyOrder.number}/pickup`, {})).status, 200)
    assert.equal((await call(first, `/rider/orders/${legacyOrder.number}/pickup`, {})).status, 409)
    const recoveredParcel = await prisma.deliveryParcel.findUniqueOrThrow({
      where: { orderId: legacyOrder.id }, include: { events: true },
    })
    assert.equal(recoveredParcel.state, 'in_transit')
    assert.equal(recoveredParcel.currentRiderId, riders[0]!.id)
    assert.ok(recoveredParcel.pickedUpAt)
    assert.equal(recoveredParcel.events.filter(event => event.kind === 'pickup').length, 1)
    const recoveredOrder = await prisma.order.findUniqueOrThrow({ where: { id: legacyOrder.id } })
    assert.equal(recoveredOrder.status, 'out_for_delivery')
    assert.equal(recoveredOrder.pickupVerifiedByRiderId, riders[0]!.id)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await prisma.$disconnect()
  }
})
