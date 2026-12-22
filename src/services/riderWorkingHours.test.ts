import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  pakistanDateKey,
  pakistanDayStartUtc,
  rollupDailyWorkingHours,
  summarizeHoursForDate,
  workedIntervalsForShift,
} from './riderWorkingHours.js'

describe('riderWorkingHours Asia/Karachi rollup', () => {
  it('maps UTC instants onto Karachi calendar dates', () => {
    // 2026-12-15 22:00 UTC = 2026-12-16 03:00 PKT
    assert.equal(pakistanDateKey(new Date('2026-12-15T22:00:00.000Z')), '2026-12-16')
    assert.equal(pakistanDayStartUtc('2026-12-16').toISOString(), '2026-12-15T19:00:00.000Z')
  })

  it('excludes breaks and sums multiple shifts on the same day without double-counting', () => {
    const day = rollupDailyWorkingHours(
      [
        {
          id: 'a',
          startedAt: new Date('2026-12-16T04:00:00.000Z'), // 09:00 PKT
          endedAt: new Date('2026-12-16T08:00:00.000Z'), // 13:00 PKT
          totalBreakMs: 30 * 60 * 1000,
          breakStartedAt: null,
          status: 'completed',
          breaks: [
            {
              startedAt: new Date('2026-12-16T06:00:00.000Z'),
              endedAt: new Date('2026-12-16T06:30:00.000Z'),
            },
          ],
        },
        {
          id: 'b',
          startedAt: new Date('2026-12-16T09:00:00.000Z'), // 14:00 PKT
          endedAt: new Date('2026-12-16T11:00:00.000Z'), // 16:00 PKT
          totalBreakMs: 0,
          breakStartedAt: null,
          status: 'completed',
          breaks: [],
        },
      ],
      { fromDate: '2026-12-16', toDate: '2026-12-16' },
    )
    assert.equal(day.length, 1)
    assert.equal(day[0]!.date, '2026-12-16')
    assert.equal(day[0]!.workedMs, (3.5 + 2) * 60 * 60 * 1000)
    assert.equal(day[0]!.breakMs, 30 * 60 * 1000)
    assert.equal(day[0]!.shiftCount, 2)
  })

  it('splits overnight shifts across Karachi date boundaries', () => {
    const days = rollupDailyWorkingHours(
      [
        {
          id: 'overnight',
          startedAt: new Date('2026-12-15T17:00:00.000Z'), // 22:00 PKT Dec 15
          endedAt: new Date('2026-12-16T01:00:00.000Z'), // 06:00 PKT Dec 16
          totalBreakMs: 0,
          breakStartedAt: null,
          status: 'completed',
          breaks: [],
        },
      ],
      { fromDate: '2026-12-15', toDate: '2026-12-16' },
    )
    const byDate = Object.fromEntries(days.map((d) => [d.date, d.workedMs]))
    assert.equal(byDate['2026-12-15'], 2 * 60 * 60 * 1000)
    assert.equal(byDate['2026-12-16'], 6 * 60 * 60 * 1000)
  })

  it('workedIntervalsForShift never returns overlapping parts', () => {
    const parts = workedIntervalsForShift({
      id: 'x',
      startedAt: new Date('2026-12-16T04:00:00.000Z'),
      endedAt: new Date('2026-12-16T08:00:00.000Z'),
      totalBreakMs: 0,
      breakStartedAt: null,
      status: 'completed',
      breaks: [
        {
          startedAt: new Date('2026-12-16T05:00:00.000Z'),
          endedAt: new Date('2026-12-16T06:00:00.000Z'),
        },
      ],
    })
    assert.deepEqual(parts, [
      {
        startMs: new Date('2026-12-16T04:00:00.000Z').getTime(),
        endMs: new Date('2026-12-16T05:00:00.000Z').getTime(),
      },
      {
        startMs: new Date('2026-12-16T06:00:00.000Z').getTime(),
        endMs: new Date('2026-12-16T08:00:00.000Z').getTime(),
      },
    ])
  })

  it('summarizeHoursForDate returns zeros for empty days', () => {
    const empty = summarizeHoursForDate([], '2026-12-16')
    assert.equal(empty.workedMs, 0)
    assert.equal(empty.shiftCount, 0)
  })
})
