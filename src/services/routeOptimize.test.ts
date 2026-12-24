import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { optimizeDeliveryRoute } from './routeOptimize.js'

describe('optimizeDeliveryRoute', () => {
  it('returns ordered stops for multi-stop input without inventing traffic', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
      code: 'Ok',
      waypoints: [{ waypoint_index: 0 }, { waypoint_index: 2 }, { waypoint_index: 1 }],
      trips: [{ distance: 2400, duration: 600, legs: [
        { distance: 900, duration: 200 }, { distance: 1500, duration: 400 },
      ] }],
    }), { status: 200 }))
    const route = await optimizeDeliveryRoute({
      origin: { id: 'origin', lat: 33.6844, lng: 73.0479 },
      stops: [
        { id: 'B', lat: 33.7, lng: 73.06 },
        { id: 'A', lat: 33.686, lng: 73.05 },
      ],
    })
    assert.equal(route.provider, 'osrm')
    assert.equal(route.trafficAware, false)
    assert.equal(route.orderedStopIds.length, 2)
    assert.ok(route.distanceKm > 0)
    assert.ok(route.durationSec > 0)
    assert.equal(route.legs.length, 2)
    assert.deepEqual(route.orderedStopIds, ['A', 'B'])
  })

  it('uses an explicitly estimated route when the provider is unavailable', async (t) => {
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('Provider unavailable') })
    const route = await optimizeDeliveryRoute({
      origin: { id: 'origin', lat: 33.6844, lng: 73.0479 },
      stops: [{ id: 'A', lat: 33.686, lng: 73.05 }],
    })
    assert.equal(route.provider, 'fallback')
    assert.ok(route.warning)
  })

  it('rejects empty stops', async () => {
    await assert.rejects(
      () =>
        optimizeDeliveryRoute({
          origin: { id: 'origin', lat: 33.68, lng: 73.04 },
          stops: [],
        }),
      /at least one/i,
    )
  })
})
