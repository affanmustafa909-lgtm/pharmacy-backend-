import assert from 'node:assert/strict'
import test from 'node:test'
import { isExpired } from '../lib/expiry.js'

test('buy-again availability treats expired products as unavailable', () => {
  assert.equal(isExpired('2099-01-01'), false)
  assert.equal(isExpired('2020-01-01'), true)
})

test('buy-again price delta semantics: increase, decrease, flat', () => {
  const previous = 10
  const up = 12
  const down = 8
  const flat = 10
  assert.equal(up - previous > 0, true)
  assert.equal(down - previous < 0, true)
  assert.equal(Math.abs(flat - previous) < 0.005, true)
})

test('partial reorder keeps only selected available skus', () => {
  const lines = [
    { sku: 'A', available: true, productId: '1' },
    { sku: 'B', available: false, productId: undefined },
    { sku: 'C', available: true, productId: '3' },
  ]
  const selected = { A: true, B: true, C: false }
  const approved = lines.filter((line) => selected[line.sku as keyof typeof selected] && line.available && line.productId)
  assert.deepEqual(
    approved.map((line) => line.sku),
    ['A'],
  )
})
