import assert from 'node:assert/strict'
import test from 'node:test'
import {
  inferPakistanMetroFromCoords,
  validateAddressTextVsGps,
  validateStoreMetroMatchesDeliveryPin,
} from './deliveryAddressConsistency.js'

test('detects Karachi text with Islamabad GPS (RX-10506 pattern)', () => {
  const result = validateAddressTextVsGps({
    city: 'Karachi',
    area: 'Local area',
    line: 'N/A, Lane, f, Local area, Karachi',
    lat: 33.6411782406945,
    lng: 73.16551208496095,
  })
  assert.equal(result.ok, false)
  if (!result.ok) {
    assert.equal(result.code, 'ADDRESS_GPS_MISMATCH')
    assert.match(result.reason, /Islamabad/i)
    assert.match(result.reason, /Karachi/i)
  }
})

test('allows consistent Islamabad city and pin', () => {
  const result = validateAddressTextVsGps({
    city: 'Islamabad',
    area: 'F-10',
    line: 'Markaz, F-10, Islamabad',
    lat: 33.6844,
    lng: 73.0479,
  })
  assert.equal(result.ok, true)
})

test('requires coordinates when validating checkout', () => {
  const result = validateAddressTextVsGps({
    city: 'Karachi',
    lat: null,
    lng: null,
  })
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.code, 'ADDRESS_GPS_REQUIRED')
})

test('inferPakistanMetroFromCoords for Ali Pharmacy Karachi pin', () => {
  assert.equal(inferPakistanMetroFromCoords(24.8607, 67.0011), 'karachi')
})

test('blocks cross-metro store vs delivery pin', () => {
  const result = validateStoreMetroMatchesDeliveryPin({
    storeLat: 24.8607,
    storeLng: 67.0011,
    destLat: 33.641,
    destLng: 73.165,
    storeName: 'Ali Pharmacy',
  })
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.code, 'CROSS_CITY_STORE')
})