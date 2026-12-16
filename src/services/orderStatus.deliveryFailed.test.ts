import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { assertStatusTransition } from './orderStatus.js'

describe('delivery_failed transitions', () => {
  it('allows out_for_delivery -> delivery_failed', () => {
    assert.doesNotThrow(() =>
      assertStatusTransition('delivery', 'out_for_delivery', 'delivery_failed'),
    )
  })

  it('blocks delivered -> delivery_failed', () => {
    assert.throws(
      () => assertStatusTransition('delivery', 'delivered', 'delivery_failed'),
      /active deliveries/i,
    )
  })

  it('blocks pickup orders from delivery_failed', () => {
    assert.throws(
      () => assertStatusTransition('pickup', 'ready_for_pickup', 'delivery_failed'),
      /not valid for pickup/i,
    )
  })
})
