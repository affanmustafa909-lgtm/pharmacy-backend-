import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { straightLineDistanceM, verifyPodGps } from './podGps.js'

describe('podGps', () => {
  it('measures straight-line meters without inventing traffic', () => {
    const meters = straightLineDistanceM({
      fromLat: 33.6844,
      fromLng: 73.0479,
      toLat: 33.6844,
      toLng: 73.0479,
    })
    assert.equal(meters, 0)
  })

  it('rejects missing destination coords instead of inventing a geofence', () => {
    const result = verifyPodGps({ addressJson: null, lat: 33.68, lng: 73.04 })
    assert.equal(result.ok, false)
    assert.match(result.reason || '', /not on file/i)
  })

  it('verifies nearby coordinates against addressJson lat/lng', () => {
    const result = verifyPodGps({
      addressJson: { lat: 33.6844, lng: 73.0479 },
      lat: 33.6845,
      lng: 73.048,
    })
    assert.equal(result.ok, true)
    assert.ok((result.distanceM ?? 9999) < 250)
  })
})
