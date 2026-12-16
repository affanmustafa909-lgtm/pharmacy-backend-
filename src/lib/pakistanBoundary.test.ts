import test from 'node:test'
import assert from 'node:assert/strict'
import { isWithinPakistan } from './pakistanBoundary.js'

test('accepts known locations inside Pakistan', () => {
  assert.equal(isWithinPakistan(24.8607, 67.0011), true) // Karachi
  assert.equal(isWithinPakistan(31.418, 73.079), true) // Faisalabad
  assert.equal(isWithinPakistan(33.6844, 73.0479), true) // Islamabad
})

test('rejects locations outside Pakistan', () => {
  assert.equal(isWithinPakistan(40.758, -73.9855), false) // New York
  assert.equal(isWithinPakistan(25.2048, 55.2708), false) // Dubai
  assert.equal(isWithinPakistan(0, 0), false)
})

test('rejects invalid coordinates', () => {
  assert.equal(isWithinPakistan(Number.NaN, 67), false)
  assert.equal(isWithinPakistan(24, Number.POSITIVE_INFINITY), false)
  assert.equal(isWithinPakistan(91, 67), false)
  assert.equal(isWithinPakistan(24, 181), false)
})
