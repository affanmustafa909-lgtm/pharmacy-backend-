import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveDeliveryDistanceKmForDisplay } from './deliveryDistanceDisplay.js'

test('returns null when destination coords are missing (ignores stale stored km)', () => {
  const km = resolveDeliveryDistanceKmForDisplay({
    storedDeliveryDistanceKm: 1435.11,
    addressJson: { lat: null, lng: null, city: 'Karachi' },
    storeLat: 24.8607,
    storeLng: 67.0011,
  })
  assert.equal(km, null)
})

test('recomputes from store and addressJson when both coords exist', () => {
  const km = resolveDeliveryDistanceKmForDisplay({
    storedDeliveryDistanceKm: 1435.11,
    addressJson: { lat: 33.6844, lng: 73.0479 },
    storeLat: 33.6408,
    storeLng: 73.1651,
  })
  assert.ok(km != null && km > 0 && km < 50, `expected local Islamabad distance, got ${km}`)
})