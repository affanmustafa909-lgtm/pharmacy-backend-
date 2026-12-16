import assert from 'node:assert/strict'
import test from 'node:test'
import { prisma } from '../lib/prisma.js'
import { buildSnapshot, computeDelta, isPrescriptionOrder } from './snapshot.js'

test('computeDelta handles zero previous period without inventing 100% growth', () => {
  assert.equal(computeDelta(0, 0), 0)
  assert.equal(computeDelta(500, 0), null)
  assert.equal(computeDelta(150, 100), 50)
  assert.equal(computeDelta(80, 100), -20)
  assert.equal(computeDelta(100, 100), 0)
})

test('isPrescriptionOrder uses authoritative prescriptionNumber and product.rxRequired', () => {
  assert.equal(
    isPrescriptionOrder({
      prescriptionNumber: 'RX-1001',
      items: [{ name: 'Panadol', product: { rxRequired: false } }],
    }),
    true,
  )
  assert.equal(
    isPrescriptionOrder({
      prescriptionNumber: '',
      items: [{ name: 'Augmentin 625mg', product: { rxRequired: true } }],
    }),
    true,
  )
  assert.equal(
    isPrescriptionOrder({
      prescriptionNumber: '',
      items: [{ name: 'Panadol 500mg', product: { rxRequired: false } }],
    }),
    false,
  )
})

test('buildSnapshot computes consistent netSales = rxRevenue + retailRevenue and independent deltas', async () => {
  const admin = await prisma.user.findFirst({ where: { role: 'ADMIN' } })
  if (!admin) return
  const snap = await buildSnapshot({
    id: admin.id,
    name: admin.name,
    email: admin.email,
    role: admin.role,
    storeId: admin.storeId ?? null,
  })
  const all = snap.metrics.all
  assert.ok(all)
  const sum = Math.round((all.rxRevenue + all.retailRevenue) * 100) / 100
  assert.equal(all.netSales, sum)
  assert.ok(all.salesDelta === null || typeof all.salesDelta === 'number')
  assert.ok(all.ordersDelta === null || typeof all.ordersDelta === 'number')
  assert.ok(all.rxDelta === null || typeof all.rxDelta === 'number')
  assert.ok(all.retailDelta === null || typeof all.retailDelta === 'number')
  assert.ok(all.refundsDelta === null || typeof all.refundsDelta === 'number')
})
