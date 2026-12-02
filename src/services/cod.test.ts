import assert from 'node:assert/strict'
import test from 'node:test'
import { amountsMatch, isCodPaymentLabel } from './cod.js'

test('isCodPaymentLabel detects approved labels only', () => {
  assert.equal(isCodPaymentLabel('Cash on delivery'), true)
  assert.equal(isCodPaymentLabel('COD'), true)
  assert.equal(isCodPaymentLabel(' cash '), true)
  assert.equal(isCodPaymentLabel('Visa'), false)
  assert.equal(isCodPaymentLabel('Apple Pay'), false)
  assert.equal(isCodPaymentLabel('Demo card (test)'), false)
})

test('amountsMatch uses cent tolerance', () => {
  assert.equal(amountsMatch(24.9, 24.9), true)
  assert.equal(amountsMatch(24.9, 24.91), true)
  assert.equal(amountsMatch(24.9, 24.88), false)
  assert.equal(amountsMatch(25, 24.98), false)
  assert.equal(amountsMatch(25, 24), false)
})
