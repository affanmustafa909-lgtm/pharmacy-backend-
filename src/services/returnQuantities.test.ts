import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveReturnItems } from './returnQuantities.js'

const original = [{ id: 'a', quantity: 5 }, { id: 'b', quantity: 2 }]

test('partial returns require explicit sellable quantities', () => {
  assert.throws(() => resolveReturnItems(original, 'partial', true))
  assert.deepEqual(resolveReturnItems(original, 'partial', true, [{ orderItemId: 'a', quantity: 2, batchNumber: 'B1' }]),
    [{ orderItemId: 'a', quantity: 2, batchNumber: 'B1' }])
  for (const items of [
    [{ orderItemId: 'a', quantity: 6 }],
    [{ orderItemId: 'missing', quantity: 1 }],
    [{ orderItemId: 'a', quantity: 1 }, { orderItemId: 'a', quantity: 1 }],
    [{ orderItemId: 'a', quantity: 1.5 }],
  ]) assert.throws(() => resolveReturnItems(original, 'partial', true, items))
})

test('intact returns require all items and damaged returns never restock', () => {
  assert.equal(resolveReturnItems(original, 'intact', true).length, 2)
  assert.throws(() => resolveReturnItems(original, 'intact', true, [{ orderItemId: 'a', quantity: 5 }]))
  assert.deepEqual(resolveReturnItems(original, 'damaged', true), [])
  assert.deepEqual(resolveReturnItems(original, 'partial', false), [])
})
