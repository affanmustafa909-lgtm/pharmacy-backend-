import assert from 'node:assert/strict'
import test from 'node:test'
import { planMarketplaceRoute, type MarketplaceDelivery } from './marketplaceRoute.js'

const base: MarketplaceDelivery = {
  orderNumber: 'A', deliveryGroupId: 'group', storeId: 's1', storeName: 'First', storeAddress: 'First street',
  storePoint: { lat: 24.9, lng: 67.1 }, destination: { lat: 24.86, lng: 67.01 },
  address: 'Customer street', needsPickup: true,
}

test('groups pharmacy pickups and consolidated deliveries after all required pickups', () => {
  const plan = planMarketplaceRoute({ lat: 24.86, lng: 67.01 }, [
    base,
    { ...base, orderNumber: 'B', storeId: 's2', storeName: 'Second', storePoint: { lat: 24.88, lng: 67.03 } },
    { ...base, orderNumber: 'C' },
  ])
  assert.equal(plan.unavailableReason, null)
  assert.deepEqual(plan.stops.map((s) => s.kind), ['pickup', 'pickup', 'delivery'])
  assert.deepEqual(new Set(plan.stops[2]!.orderNumbers), new Set(['A', 'B', 'C']))
  assert.ok(plan.durationSec > 0)
})

test('already collected parcels need no additional pickup', () => {
  const plan = planMarketplaceRoute({ lat: 24.86, lng: 67.01 }, [{ ...base, needsPickup: false, storePoint: null }])
  assert.deepEqual(plan.stops.map((s) => s.kind), ['delivery'])
})

test('different checkouts at the same address remain separate deliveries', () => {
  const plan = planMarketplaceRoute({ lat: 24.86, lng: 67.01 }, [
    { ...base, needsPickup: false },
    { ...base, orderNumber: 'B', deliveryGroupId: 'other', needsPickup: false },
  ])
  assert.equal(plan.stops.length, 2)
})

test('missing pharmacy coordinates are reported without inventing a route', () => {
  const plan = planMarketplaceRoute({ lat: 24.86, lng: 67.01 }, [{ ...base, storePoint: null }])
  assert.equal(plan.stops.length, 0)
  assert.match(plan.unavailableReason!, /First/)
})
