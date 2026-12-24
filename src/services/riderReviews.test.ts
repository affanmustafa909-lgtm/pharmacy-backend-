import assert from 'node:assert/strict'
import test from 'node:test'
import { summarizeRiderReviews } from './riderReviews.js'

test('review summary excludes hidden and removed reviews', () => {
  const summary = summarizeRiderReviews([
    { rating: 5, status: 'published' },
    { rating: 1, status: 'hidden' },
    { rating: 1, status: 'removed' },
    { rating: 4, status: 'published' },
  ])
  assert.equal(summary.averageRating, 4.5)
  assert.equal(summary.reviewCount, 2)
  assert.deepEqual(summary.distribution, { 1: 0, 2: 0, 3: 0, 4: 1, 5: 1 })
})

test('review summary is null/empty without published reviews', () => {
  const summary = summarizeRiderReviews([
    { rating: 5, status: 'hidden' },
    { rating: 2, status: 'removed' },
  ])
  assert.equal(summary.averageRating, null)
  assert.equal(summary.reviewCount, 0)
  assert.equal(summary.distribution, null)
})
