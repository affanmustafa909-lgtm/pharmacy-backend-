import assert from 'node:assert/strict'
import test from 'node:test'
import { pakistanDateKey } from './riderWorkingHours.js'
import {
  calculateAverageDeliveryDurationMinutes,
  calculateFailedDeliveryRate,
  resolveRangeWindow,
} from './riderOps.js'

test('earnings range today returns local day bounds', () => {
  const window = resolveRangeWindow('today')
  assert.ok(window.from)
  assert.ok(window.to)
  assert.equal(window.from!.toISOString().slice(11, 19), '19:00:00')
  assert.equal(window.to!.toISOString().slice(11, 19), '18:59:59')
  assert.equal(window.label, 'Today')
})

test('lifetime range has open bounds', () => {
  const window = resolveRangeWindow('lifetime')
  assert.equal(window.from, null)
  assert.equal(window.to, null)
})

test('custom range requires valid dates', () => {
  assert.throws(() => resolveRangeWindow('custom'), /Custom range/)
  assert.throws(() => resolveRangeWindow('custom', '2026-02-30', '2026-03-03'), /Custom range/)
  assert.throws(() => resolveRangeWindow('custom', '2026-03-03', '2026-03-01'), /Custom range/)
  const window = resolveRangeWindow('custom', '2026-12-01', '2026-12-03')
  assert.ok(window.from)
  assert.ok(window.to)
  assert.ok(window.to!.getTime() >= window.from!.getTime())
  assert.equal(pakistanDateKey(window.from!), '2026-12-01')
  assert.equal(pakistanDateKey(window.to!), '2026-12-03')
})

test('average delivery duration ignores missing and invalid inputs', () => {
  assert.equal(calculateAverageDeliveryDurationMinutes([]), null)
  assert.equal(calculateAverageDeliveryDurationMinutes([-5, Number.NaN, Number.POSITIVE_INFINITY]), null)
  assert.equal(calculateAverageDeliveryDurationMinutes([20, 40]), 30)
})

test('failed delivery rate uses delivered plus unique failed orders', () => {
  assert.equal(calculateFailedDeliveryRate(8, 2), 20)
  assert.equal(calculateFailedDeliveryRate(0, 0), null)
})
