import assert from 'node:assert/strict'
import test from 'node:test'
import { assertStatusTransition } from './orderStatus.js'

test('delivery flow allows confirm → pickup → deliver', () => {
  assert.doesNotThrow(() => assertStatusTransition('express', 'placed', 'preparing'))
  assert.doesNotThrow(() => assertStatusTransition('express', 'preparing', 'out_for_delivery'))
  assert.doesNotThrow(() => assertStatusTransition('express', 'out_for_delivery', 'delivered'))
})

test('delivery flow rejects skipped steps', () => {
  assert.throws(() => assertStatusTransition('express', 'placed', 'out_for_delivery'), /Skip status/)
  assert.throws(() => assertStatusTransition('express', 'placed', 'delivered'), /Skip status/)
  assert.throws(() => assertStatusTransition('express', 'preparing', 'delivered'), /Skip status/)
})

test('delivery flow rejects reverse transitions', () => {
  assert.throws(
    () => assertStatusTransition('express', 'out_for_delivery', 'preparing'),
    /Cannot move from/,
  )
})

test('pickup flow uses ready_for_pickup / collected', () => {
  assert.doesNotThrow(() => assertStatusTransition('pickup', 'placed', 'preparing'))
  assert.doesNotThrow(() => assertStatusTransition('pickup', 'preparing', 'ready_for_pickup'))
  assert.doesNotThrow(() => assertStatusTransition('pickup', 'ready_for_pickup', 'collected'))
  assert.throws(() => assertStatusTransition('pickup', 'placed', 'delivered'), /not valid for pickup/)
})

test('cancelled terminal rules', () => {
  assert.doesNotThrow(() => assertStatusTransition('express', 'preparing', 'cancelled'))
  assert.throws(() => assertStatusTransition('express', 'delivered', 'cancelled'), /cannot be cancelled/)
  assert.throws(() => assertStatusTransition('express', 'cancelled', 'preparing'), /Cancelled orders/)
})
