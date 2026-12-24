import assert from 'node:assert/strict'
import test from 'node:test'
import { prisma } from '../lib/prisma.js'
import { placeMultiStoreCheckout } from './orders.js'

test('multi-pharmacy delivery reserves one rider or leaves the whole group for dispatch', async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid')
  assert.equal(process.env.HERA_DISPOSABLE_TEST_DB, 'confirmed')
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.port, '5437')
  assert.match(url.pathname, /^\/hera_marketplace_test_[0-9]+$/)
  const [db] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`
  assert.equal(url.pathname, `/${db!.name}`)
  const previousCapacity = process.env.RIDER_MAX_ACTIVE_ORDERS
  try {
    const suffix = Date.now().toString(36)
    const customer = await prisma.user.create({ data: { email: `network-${suffix}@example.invalid`, name: 'Test customer', role: 'CUSTOMER', passwordHash: 'test-only' } })
    const stores = await Promise.all(['A', 'B'].map(label => prisma.store.create({ data: {
      code: `N${label}${suffix}`, name: `Network ${label}`, address: 'Islamabad', city: 'Islamabad',
      mapLat: 33.6844, mapLng: 73.0479, openUntil: '23:59', isOpen: true, acceptingOrders: true,
    } })))
    const products = await Promise.all(stores.map((store, i) => prisma.product.create({ data: {
      storeId: store.id, sku: `N-${suffix}-${i}`, name: 'Test product', price: 100, stock: 10, onlineSale: true, published: true,
    } })))
    const user = await prisma.user.create({ data: { email: `rider-${suffix}@example.invalid`, name: 'Test rider', role: 'RIDER', passwordHash: 'test-only' } })
    const rider = await prisma.rider.create({ data: { userId: user.id, storeId: stores[0]!.id, name: user.name, active: true, approvalStatus: 'approved', isOnline: true, isPrimary: true } })
    const address = await prisma.customerAddress.create({ data: { customerId: customer.id, label: 'Home', line: 'Test Road', city: 'Islamabad', latitude: 33.6844, longitude: 73.0479 } })
    const input = { customerId: customer.id, addressId: address.id, deliveryType: 'express' as const,
      paymentLabel: 'Cash on Delivery', paymentStatus: 'unpaid' as const, recipientName: 'Test customer',
      recipientPhone: '0000000000', addressLine: 'Test Road', confirmSplit: true,
      items: products.map(p => ({ productId: p.id, quantity: 1 })) }
    process.env.RIDER_MAX_ACTIVE_ORDERS = '10'
    const placed = await placeMultiStoreCheckout({ ...input, idempotencyKey: `group-${suffix}` })
    assert.equal(placed.orders.length, 2)
    assert.ok(placed.orders.every(order => order.riderId === rider.id))
    process.env.RIDER_MAX_ACTIVE_ORDERS = '1'
    const waiting = await placeMultiStoreCheckout({ ...input, idempotencyKey: `waiting-${suffix}` })
    assert.ok(waiting.orders.every(order => order.riderId === null))
  } finally {
    if (previousCapacity === undefined) delete process.env.RIDER_MAX_ACTIVE_ORDERS
    else process.env.RIDER_MAX_ACTIVE_ORDERS = previousCapacity
    await prisma.$disconnect()
  }
})
