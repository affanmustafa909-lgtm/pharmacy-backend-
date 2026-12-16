import assert from 'node:assert/strict'
import test from 'node:test'
import { mapChatMessage } from './pharmacistChat.js'

test('mapChatMessage normalizes staff and patient senders', () => {
  const staff = mapChatMessage({
    id: '1',
    from: 'staff',
    text: 'Hello from pharmacy',
    at: 'Nov 27, 3:00 PM',
    createdAt: new Date('2026-11-27T10:00:00.000Z'),
  })
  assert.equal(staff.from, 'staff')
  assert.equal(staff.text, 'Hello from pharmacy')

  const patient = mapChatMessage({
    id: '2',
    from: 'patient',
    text: 'Need advice',
    at: '',
    createdAt: new Date('2026-11-27T10:01:00.000Z'),
  })
  assert.equal(patient.from, 'patient')
  assert.ok(patient.at.length > 0)
  assert.equal(patient.createdAt, '2026-11-27T10:01:00.000Z')
})

test('unknown from values are treated as patient (customer-safe)', () => {
  const mapped = mapChatMessage({
    id: '3',
    from: 'something-else',
    text: 'hi',
    at: 'now',
    createdAt: new Date(),
  })
  assert.equal(mapped.from, 'patient')
})
