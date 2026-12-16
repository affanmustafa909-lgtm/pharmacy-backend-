import assert from 'node:assert/strict'
import test from 'node:test'
import { resolveRangeWindow } from './riderOps.js'

test('earnings range today returns local day bounds', () => {
  const window = resolveRangeWindow('today')
  assert.ok(window.from)
  assert.ok(window.to)
  assert.equal(window.from!.getHours(), 0)
  assert.equal(window.to!.getHours(), 23)
  assert.equal(window.label, 'Today')
})

test('lifetime range has open bounds', () => {
  const window = resolveRangeWindow('lifetime')
  assert.equal(window.from, null)
  assert.equal(window.to, null)
})

test('custom range requires valid dates', () => {
  assert.throws(() => resolveRangeWindow('custom'), /Custom range/)
  const window = resolveRangeWindow('custom', '2026-12-01', '2026-12-03')
  assert.ok(window.from)
  assert.ok(window.to)
  assert.ok(window.to!.getTime() >= window.from!.getTime())
})
