import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { resolveCheckoutCoords } from './deliveryAddress.js'
import { destinationCoordsFromAddressJson } from './pickupVerify.js'

describe('resolveCheckoutCoords + tracking destination', () => {
  it('accepts latitude/longitude aliases used by Customer App addresses', () => {
    const coords = resolveCheckoutCoords({
      latitude: 24.8138,
      longitude: 67.0224,
      street: 'Main Blvd',
    })
    assert.deepEqual(coords, { lat: 24.8138, lng: 67.0224 })

    const destination = destinationCoordsFromAddressJson({
      ...coords,
      line: '12 Main Blvd, Clifton, Karachi',
    })
    assert.equal(destination.latitude, 24.8138)
    assert.equal(destination.longitude, 67.0224)
  })

  it('accepts lat/lng aliases', () => {
    assert.deepEqual(resolveCheckoutCoords({ lat: 24.86, lng: 67.01 }), {
      lat: 24.86,
      lng: 67.01,
    })
  })

  it('returns nulls when coordinates are missing — never invents', () => {
    assert.deepEqual(resolveCheckoutCoords({ city: 'Karachi' }), { lat: null, lng: null })
    assert.deepEqual(
      destinationCoordsFromAddressJson({ line: 'Karachi only' }),
      { latitude: null, longitude: null },
    )
  })
})
