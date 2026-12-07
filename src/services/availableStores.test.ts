import test from 'node:test'
import assert from 'node:assert/strict'
import { decideStoreDeliveryAvailability } from './availableStores.js'

test('nearby coordinates stay available within default radius', () => {
  const result = decideStoreDeliveryAvailability({
    storeName: 'Ali Pharmacy',
    storeCity: 'Karachi',
    storeAddress: 'Tariq Road, Karachi',
    storeCountry: 'Pakistan',
    maxDeliveryDistanceKm: null,
    customerCity: 'Karachi',
    customerCountry: 'Pakistan',
    distanceKm: 4.2,
  })
  assert.equal(result.available, true)
})

test('far coordinates remain unavailable without city-list coverage', () => {
  const result = decideStoreDeliveryAvailability({
    storeName: 'Ali Pharmacy',
    storeCity: 'Karachi',
    storeAddress: 'Tariq Road, Karachi',
    storeCountry: 'Pakistan',
    maxDeliveryDistanceKm: null,
    customerCity: null,
    customerCountry: null,
    distanceKm: 11_000,
  })
  assert.equal(result.available, false)
  assert.match(result.reason ?? '', /outside|delivery|km/i)
})

test('Admin deliveryCities enables Lahore without local radius', () => {
  const result = decideStoreDeliveryAvailability({
    storeName: 'Ali Pharmacy',
    storeCity: 'Karachi',
    storeAddress: 'Tariq Road, Karachi',
    storeCountry: 'Pakistan',
    deliveryCities: ['Karachi', 'Lahore'],
    maxDeliveryDistanceKm: 30,
    customerCity: 'Lahore',
    customerCountry: 'Pakistan',
    distanceKm: 1200,
  })
  assert.equal(result.available, true)
})

test('unsupported Pakistan city is unavailable when city list is set', () => {
  const result = decideStoreDeliveryAvailability({
    storeName: 'Ali Pharmacy',
    storeCity: 'Karachi',
    storeAddress: 'Tariq Road, Karachi',
    storeCountry: 'Pakistan',
    deliveryCities: ['Karachi'],
    maxDeliveryDistanceKm: 30,
    customerCity: 'Peshawar',
    customerCountry: 'Pakistan',
    distanceKm: null,
  })
  assert.equal(result.available, false)
  assert.match(result.reason ?? '', /does not deliver|Peshawar|Served areas/i)
})

test('matching city without distance stays available', () => {
  const result = decideStoreDeliveryAvailability({
    storeName: 'Ali Pharmacy',
    storeCity: 'Karachi',
    storeAddress: 'Tariq Road, Karachi',
    storeCountry: 'Pakistan',
    maxDeliveryDistanceKm: 30,
    customerCity: 'Karachi',
    customerCountry: 'Pakistan',
    distanceKm: null,
  })
  assert.equal(result.available, true)
})
