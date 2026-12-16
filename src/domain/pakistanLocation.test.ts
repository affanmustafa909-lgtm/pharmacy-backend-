import test from 'node:test'
import assert from 'node:assert/strict'
import {
  customerCityInDeliveryCities,
  isCustomerListableStore,
  isPakistanCoordinate,
  looksLikeForeignDemoStore,
  parseDeliveryCities,
} from './pakistanLocation.js'

test('detects NYC demo stores as foreign', () => {
  assert.equal(
    looksLikeForeignDemoStore({
      address: '245 Park Ave, New York, NY',
      mapLat: 40.7549,
      mapLng: -73.974,
      phone: '+1 (212) 555-0100',
    }),
    true,
  )
})

test('Pakistan coordinates are recognized', () => {
  assert.equal(isPakistanCoordinate(24.8607, 67.0011), true)
  assert.equal(isPakistanCoordinate(40.75, -73.98), false)
})

test('foreign demo stores are not customer-listable', () => {
  assert.equal(
    isCustomerListableStore({
      status: 'active',
      address: '245 Park Ave, New York, NY',
      mapLat: 40.7549,
      mapLng: -73.974,
      country: '',
    }),
    false,
  )
})

test('Pakistan pin is customer-listable; country without pin is not', () => {
  assert.equal(
    isCustomerListableStore({
      status: 'active',
      address: 'Pending Admin address',
      country: 'Pakistan',
      mapLat: 24.8607,
      mapLng: 67.0011,
    }),
    true,
  )
  assert.equal(
    isCustomerListableStore({
      status: 'active',
      address: 'Location pending — set in Admin',
      country: 'Pakistan',
      mapLat: null,
      mapLng: null,
    }),
    false,
  )
})

test('delivery cities parse and match Lahore without inventing coverage', () => {
  const cities = parseDeliveryCities('Karachi, Lahore')
  assert.deepEqual(cities, ['Karachi', 'Lahore'])
  assert.equal(customerCityInDeliveryCities(cities, 'Lahore', null), true)
  assert.equal(customerCityInDeliveryCities(cities, 'Peshawar', null), false)
  assert.equal(customerCityInDeliveryCities([], 'Lahore', null), false)
})
