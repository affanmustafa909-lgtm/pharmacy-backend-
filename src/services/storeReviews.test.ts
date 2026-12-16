import assert from 'node:assert/strict'
import test from 'node:test'
import { averageStoreRating, isCompletedOrderStatus } from './storeReviews.js'

test('only delivered and collected orders are completed for reviews', () => {
  assert.equal(isCompletedOrderStatus('delivered'), true)
  assert.equal(isCompletedOrderStatus('collected'), true)
  assert.equal(isCompletedOrderStatus('placed'), false)
  assert.equal(isCompletedOrderStatus('preparing'), false)
  assert.equal(isCompletedOrderStatus('out_for_delivery'), false)
  assert.equal(isCompletedOrderStatus('cancelled'), false)
  assert.equal(isCompletedOrderStatus('ready_for_pickup'), false)
})

test('store rating average rounds to one decimal place', () => {
  assert.equal(averageStoreRating([]), 0)
  assert.equal(averageStoreRating([5]), 5)
  assert.equal(averageStoreRating([5, 4]), 4.5)
  assert.equal(averageStoreRating([5, 5, 4]), 4.7)
  assert.equal(averageStoreRating([1, 2, 3, 4, 5]), 3)
})
