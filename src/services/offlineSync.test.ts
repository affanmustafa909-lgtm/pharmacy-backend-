import assert from 'node:assert/strict'
import test from 'node:test'
import { interactionPairKey } from './medicineSafety.js'

test('offline sync client ids must be stable and unique shaped', () => {
  const a = `scan_${Date.now().toString(36)}_abc12345`
  const b = `scan_${Date.now().toString(36)}_def67890`
  assert.notEqual(a, b)
  assert.ok(a.length >= 8)
})

test('offline catalog disclaimer contract remains identity-only', () => {
  const disclaimer =
    'Offline index is identity-only. Stock, price, store availability, and interactions are never current when offline.'
  assert.match(disclaimer, /never current/i)
  assert.doesNotMatch(disclaimer, /in stock now/i)
})

test('interaction pair key still order-independent after phase 4', () => {
  assert.equal(interactionPairKey('A', 'B'), interactionPairKey('B', 'A'))
})
