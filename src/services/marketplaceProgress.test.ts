import test from 'node:test'
import assert from 'node:assert/strict'
import { marketplaceProgress } from './marketplaceProgress.js'

test('a group is delivered only when every parcel is delivered', () => {
  assert.equal(marketplaceProgress([{ status: 'delivered' }, { status: 'out_for_delivery' }]).status, 'partially_delivered')
  assert.equal(marketplaceProgress([{ status: 'delivered' }, { status: 'delivered' }]).status, 'delivered')
  assert.notEqual(marketplaceProgress([]).status, 'delivered')
})

test('failed and cancelled parcels remain visible in group progress', () => {
  assert.deepEqual(marketplaceProgress([{ status: 'delivered' }, { status: 'returned_to_pharmacy' }, { status: 'cancelled' }]), {
    status: 'needs_attention', total: 3, delivered: 1, cancelled: 1, needsAttention: 1,
  })
  assert.equal(marketplaceProgress([{ status: 'cancelled' }]).status, 'cancelled')
  assert.equal(marketplaceProgress([{ status: 'delivered' }, { status: 'cancelled' }]).status, 'partially_delivered')
})
