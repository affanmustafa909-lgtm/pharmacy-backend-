import assert from 'node:assert/strict'
import test from 'node:test'
import { locationFreshness, STALE_LOCATION_MS } from './locationFreshness.js'

test('unavailable when coords or timestamp missing', () => {
  assert.equal(locationFreshness({}).freshness, 'unavailable')
  assert.equal(
    locationFreshness({ latitude: 40, longitude: -73 }).freshness,
    'unavailable',
  )
})

test('fresh within stale window', () => {
  const now = Date.now()
  const result = locationFreshness({
    latitude: 40.7,
    longitude: -73.9,
    recordedAt: new Date(now - 30_000),
    now,
  })
  assert.equal(result.freshness, 'fresh')
  assert.equal(result.stale, false)
})

test('stale after threshold', () => {
  const now = Date.now()
  const result = locationFreshness({
    latitude: 40.7,
    longitude: -73.9,
    recordedAt: new Date(now - STALE_LOCATION_MS - 1),
    now,
  })
  assert.equal(result.freshness, 'stale')
  assert.equal(result.stale, true)
})
