import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

/**
 * Pure working-time math mirrors serializeShift in riderDutyShifts.ts.
 * Keeps break exclusion and non-negative duration covered without a DB.
 */
function workedMs(input: {
  startedAt: Date
  endedAt: Date | null
  totalBreakMs: number
  breakStartedAt: Date | null
  onBreak: boolean
  now: Date
}) {
  let totalBreakMs = input.totalBreakMs
  if (input.onBreak && input.breakStartedAt) {
    totalBreakMs += Math.max(0, input.now.getTime() - input.breakStartedAt.getTime())
  }
  const endMs = (input.endedAt ?? input.now).getTime()
  return Math.max(0, endMs - input.startedAt.getTime() - totalBreakMs)
}

describe('rider duty working hours (per-shift)', () => {
  it('excludes closed breaks from worked time', () => {
    const startedAt = new Date('2026-12-16T09:00:00.000Z')
    const endedAt = new Date('2026-12-16T11:00:00.000Z')
    const ms = workedMs({
      startedAt,
      endedAt,
      totalBreakMs: 15 * 60 * 1000,
      breakStartedAt: null,
      onBreak: false,
      now: endedAt,
    })
    assert.equal(ms, 105 * 60 * 1000)
  })

  it('includes an open break in totalBreakMs while on break', () => {
    const startedAt = new Date('2026-12-16T09:00:00.000Z')
    const breakStartedAt = new Date('2026-12-16T10:00:00.000Z')
    const now = new Date('2026-12-16T10:20:00.000Z')
    const ms = workedMs({
      startedAt,
      endedAt: null,
      totalBreakMs: 0,
      breakStartedAt,
      onBreak: true,
      now,
    })
    assert.equal(ms, 60 * 60 * 1000)
  })

  it('never returns negative worked time', () => {
    const startedAt = new Date('2026-12-16T09:00:00.000Z')
    const now = new Date('2026-12-16T09:10:00.000Z')
    const ms = workedMs({
      startedAt,
      endedAt: null,
      totalBreakMs: 60 * 60 * 1000,
      breakStartedAt: null,
      onBreak: false,
      now,
    })
    assert.equal(ms, 0)
  })
})
