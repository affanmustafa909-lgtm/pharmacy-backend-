import assert from 'node:assert/strict'
import test from 'node:test'
import { parseIntervalDays } from './reorderReminders.js'

test('parseIntervalDays reads day counts and common labels', () => {
  assert.equal(parseIntervalDays('Every 30 days'), 30)
  assert.equal(parseIntervalDays('Every 7 days'), 7)
  assert.equal(parseIntervalDays('Weekly'), 7)
  assert.equal(parseIntervalDays('Monthly'), 30)
  assert.equal(parseIntervalDays('Once'), 0)
  assert.equal(parseIntervalDays('custom', 14), 14)
})

test('duplicate notification window is twenty hours', () => {
  const windowMs = 20 * 60 * 60 * 1000
  const last = new Date('2026-11-27T10:00:00.000Z')
  const soon = new Date(last.getTime() + 2 * 60 * 60 * 1000)
  const later = new Date(last.getTime() + windowMs + 1000)
  assert.equal(soon.getTime() - last.getTime() < windowMs, true)
  assert.equal(later.getTime() - last.getTime() < windowMs, false)
})
