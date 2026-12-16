import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  destinationCoordsFromAddressJson,
  matchPickupCodeAgainstOrder,
  normalizePickupCode,
} from './pickupVerify.js'

describe('pickupVerify helpers', () => {
  it('normalizes codes', () => {
    assert.equal(normalizePickupCode(' ord-1001 '), 'ORD1001')
    assert.equal(normalizePickupCode('SKU_7788'), 'SKU7788')
  })

  it('matches order number and rejects unrelated codes', () => {
    const order = {
      number: 'ORD-1001',
      items: [
        {
          productId: 'p1',
          sku: 'SKU-7788',
          product: { barcode: '6281001234567' },
        },
      ],
    }
    assert.equal(matchPickupCodeAgainstOrder('ord-1001', order).ok, true)
    assert.equal(matchPickupCodeAgainstOrder('SKU-7788', order).ok, true)
    assert.equal(matchPickupCodeAgainstOrder('6281001234567', order).ok, true)
    assert.equal(matchPickupCodeAgainstOrder('OTHER-999', order).ok, false)
  })

  it('exposes destination coords only when real lat/lng exist', () => {
    assert.deepEqual(destinationCoordsFromAddressJson({ lat: 24.86, lng: 67.0 }), {
      latitude: 24.86,
      longitude: 67.0,
    })
    assert.deepEqual(destinationCoordsFromAddressJson({ line: 'Karachi' }), {
      latitude: null,
      longitude: null,
    })
    assert.deepEqual(destinationCoordsFromAddressJson(null), {
      latitude: null,
      longitude: null,
    })
  })
})
