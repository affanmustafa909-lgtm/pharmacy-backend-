import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  assertPickupVerified,
  destinationCoordsFromAddressJson,
  expectedPackageCode,
  matchPickupCodeAgainstOrder,
  normalizePickupCode,
  validatePickupQuantities,
} from './pickupVerify.js'

describe('pickupVerify helpers', () => {
  it('normalizes codes', () => {
    assert.equal(normalizePickupCode(' ord-1001 '), 'ORD-1001')
    assert.equal(normalizePickupCode('SKU_7788'), 'SKU_7788')
  })

  it('matches order number, package ID, and rejects unrelated codes', () => {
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
    assert.equal(expectedPackageCode(order), 'PKG-ORD-1001')
    assert.equal(matchPickupCodeAgainstOrder('PKG-ORD-1001', order).ok, true)
    assert.equal(matchPickupCodeAgainstOrder('ord-1001', order).ok, true)
    assert.equal(matchPickupCodeAgainstOrder('SKU-7788', order).ok, true)
    assert.equal(matchPickupCodeAgainstOrder('6281001234567', order).ok, true)
    assert.equal(matchPickupCodeAgainstOrder('OTHER-999', order).ok, false)
    for (const code of ['1001', 'ORD-100', 'SKU-778', 'SKU7788', 'PKG-ORD-1001-extra']) {
      assert.equal(matchPickupCodeAgainstOrder(code, order).ok, false)
    }
  })

  it('validates item quantities and detects missing and extra items', () => {
    const items = [
      { productId: 'p1', sku: 'SKU-1', name: 'Panadol', quantity: 2 },
      { productId: 'p2', sku: 'SKU-2', name: 'Brufen', quantity: 1 },
    ]
    assert.equal(
      validatePickupQuantities(items, [
        { sku: 'SKU-1', actualQuantity: 2 },
        { sku: 'SKU-2', actualQuantity: 1 },
      ]).ok,
      true,
    )
    const missingRes = validatePickupQuantities(items, [
      { sku: 'SKU-1', actualQuantity: 1 },
      { sku: 'SKU-2', actualQuantity: 1 },
    ])
    assert.equal(missingRes.ok, false)
    if (!missingRes.ok) {
      assert.equal(missingRes.missing.length, 1)
    }
    const extraRes = validatePickupQuantities(items, [
      { sku: 'SKU-1', actualQuantity: 2 },
      { sku: 'SKU-2', actualQuantity: 1 },
      { sku: 'SKU-EXTRA', actualQuantity: 1 },
    ])
    assert.equal(extraRes.ok, false)
    if (!extraRes.ok) {
      assert.equal(extraRes.extra.length, 1)
    }
  })

  it('rejects ambiguous identifiers across different products', () => {
    const order = { number: 'ORD-1', items: [
      { productId: 'p1', sku: 'SKU-1', product: { barcode: 'SHARED' } },
      { productId: 'p2', sku: 'SKU-2', product: { barcode: 'SHARED' } },
    ] }
    assert.equal(matchPickupCodeAgainstOrder('SHARED', order).ok, false)
  })

  it('blocks pickup when rejected or unverified', () => {
    assert.throws(() => assertPickupVerified({ status: 'preparing', pickupVerifiedAt: new Date(), pickupQuantityVerified: false }), /Verify the order barcode/)
    assert.doesNotThrow(() => assertPickupVerified({ status: 'preparing', pickupVerifiedAt: new Date(), pickupQuantityVerified: true }))
    assert.throws(
      () => assertPickupVerified({ status: 'preparing', pickupVerifiedAt: null }),
      /Verify the order barcode/,
    )
    assert.throws(
      () =>
        assertPickupVerified({
          status: 'preparing',
          pickupVerifiedAt: new Date(),
          pickupRejectedAt: new Date(),
        }),
      /rejected at pickup/,
    )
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
