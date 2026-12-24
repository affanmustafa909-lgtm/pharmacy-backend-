import assert from 'node:assert/strict'
import test from 'node:test'
import { prisma } from '../lib/prisma.js'
import { placeMultiStoreCheckout } from './orders.js'

test('multi-pharmacy checkout commits every sub-order or none', async () => {
  const url = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid')
  assert.equal(process.env.HERA_DISPOSABLE_TEST_DB, 'confirmed')
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.port, '5437')
  assert.match(url.pathname, /^\/hera_marketplace_test_[0-9]+$/)
  const [db] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`
  assert.equal(url.pathname, `/${db.name}`)
  const suffix = Date.now().toString(36)
  try {
    const customer = await prisma.user.create({ data: {
      email: `marketplace.${suffix}@example.com`, name: 'Marketplace fixture',
      role: 'CUSTOMER', passwordHash: 'test-only',
    } })
    const stores = await Promise.all(['A', 'B'].map((label) => prisma.store.create({ data: {
      code: `M${label}${suffix}`, name: `Fixture ${label}`, address: 'Test address', openUntil: '23:59',
    } })))
    const products = await Promise.all(stores.map((store, index) => prisma.product.create({ data: {
      storeId: store.id, sku: `M-${suffix}-${index}`, name: `Fixture product ${index}`,
      price: 100 + index * 50, stock: 10, onlineSale: true, published: true, rxRequired: index === 1,
    } })))
    const input = {
      customerId: customer.id, idempotencyKey: `marketplace-${suffix}`,
      deliveryType: 'pickup' as const, paymentLabel: 'Cash on delivery', paymentStatus: 'unpaid' as const,
      recipientName: 'Fixture customer', recipientPhone: '0000000000', addressLine: '',
      items: products.map((product) => ({ productId: product.id, quantity: 1 })), confirmSplit: true,
    }
    await assert.rejects(placeMultiStoreCheckout(input), /prescription/i)
    assert.equal(await prisma.checkoutGroup.count({ where: { idempotencyKey: input.idempotencyKey } }), 0)
    assert.equal(await prisma.order.count({ where: { customerId: customer.id } }), 0)
    const unchanged = await prisma.product.findMany({ where: { id: { in: products.map((p) => p.id) } } })
    assert.ok(unchanged.every((product) => product.stock === 10))
    await prisma.product.update({ where: { id: products[1]!.id }, data: { rxRequired: false } })
    const placed = await placeMultiStoreCheckout(input)
    assert.equal(placed.orders.length, 2)
    assert.deepEqual(new Set(placed.orders.map((order) => order.storeId)), new Set(stores.map((store) => store.id)))
    assert.ok(placed.orders.every((order) => order.checkoutGroupId === placed.checkoutGroupId))
    assert.equal(placed.combinedTotal, placed.orders.reduce((sum, order) => sum + Number(order.total), 0))
    assert.notEqual(placed.orders[0]!.number, placed.orders[1]!.number)
    const repeated = await placeMultiStoreCheckout(input)
    assert.equal(repeated.checkoutGroupId, placed.checkoutGroupId)
    assert.equal(repeated.reused, true)
    const remaining = await prisma.product.findMany({ where: { id: { in: products.map((p) => p.id) } } })
    assert.ok(remaining.every((product) => product.stock === 9))
    const concurrent = await Promise.all(['one', 'two'].map((key) =>
      placeMultiStoreCheckout({ ...input, idempotencyKey: `${input.idempotencyKey}-${key}` })))
    const numbers = concurrent.flatMap((group) => group.orders.map((order) => order.number))
    assert.equal(new Set(numbers).size, 4)
    const finalStock = await prisma.product.findMany({ where: { id: { in: products.map((p) => p.id) } } })
    assert.ok(finalStock.every((product) => product.stock === 7))
  } finally {
    await prisma.$disconnect()
  }
})
