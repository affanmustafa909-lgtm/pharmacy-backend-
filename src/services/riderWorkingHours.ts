/**
 * Daily working-hours rollup in Asia/Karachi.
 * Splits shift work across calendar-day boundaries, excludes breaks, and never
 * double-counts intervals (each shift contributes once via its timeline).
 */

export const RIDER_HOURS_TIMEZONE = 'Asia/Karachi'

export type ShiftBreakInterval = {
  startedAt: Date
  endedAt: Date | null
}

export type ShiftHoursInput = {
  id: string
  startedAt: Date
  endedAt: Date | null
  totalBreakMs: number
  breakStartedAt: Date | null
  status: string
  breaks?: ShiftBreakInterval[]
}

export type DayHoursSummary = {
  date: string
  timezone: typeof RIDER_HOURS_TIMEZONE
  workedMs: number
  breakMs: number
  shiftCount: number
  shiftIds: string[]
}

type Interval = { startMs: number; endMs: number }

export function pakistanDateKey(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: RIDER_HOURS_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at)
}

/** Midnight Asia/Karachi for YYYY-MM-DD (Pakistan has no DST → fixed +05:00). */
export function pakistanDayStartUtc(dateKey: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new Error(`Invalid date key: ${dateKey}`)
  }
  return new Date(`${dateKey}T00:00:00+05:00`)
}

export function pakistanDayEndUtc(dateKey: string): Date {
  const start = pakistanDayStartUtc(dateKey)
  return new Date(start.getTime() + 24 * 60 * 60 * 1000)
}

function enumerateDayKeys(fromKey: string, toKeyInclusive: string): string[] {
  const keys: string[] = []
  let cursor = pakistanDayStartUtc(fromKey)
  const end = pakistanDayStartUtc(toKeyInclusive)
  while (cursor.getTime() <= end.getTime()) {
    keys.push(pakistanDateKey(cursor))
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000)
  }
  return keys
}

function subtractBreaks(work: Interval, breaks: Interval[]): Interval[] {
  let parts: Interval[] = [work]
  for (const br of breaks) {
    const next: Interval[] = []
    for (const part of parts) {
      if (br.endMs <= part.startMs || br.startMs >= part.endMs) {
        next.push(part)
        continue
      }
      if (br.startMs > part.startMs) {
        next.push({ startMs: part.startMs, endMs: br.startMs })
      }
      if (br.endMs < part.endMs) {
        next.push({ startMs: br.endMs, endMs: part.endMs })
      }
    }
    parts = next
  }
  return parts
}

function resolveBreakIntervals(shift: ShiftHoursInput, nowMs: number): Interval[] {
  if (shift.breaks && shift.breaks.length > 0) {
    return shift.breaks
      .map((b) => ({
        startMs: b.startedAt.getTime(),
        endMs: (b.endedAt ?? (shift.status === 'on_break' ? new Date(nowMs) : b.startedAt)).getTime(),
      }))
      .filter((b) => b.endMs > b.startMs)
  }

  // Fallback when break rows are unavailable: apply totalBreakMs (+ open break) as a
  // single block ending at shift end so daily split still excludes break time once.
  let breakMs = shift.totalBreakMs
  if (shift.status === 'on_break' && shift.breakStartedAt) {
    breakMs += Math.max(0, nowMs - shift.breakStartedAt.getTime())
  }
  if (breakMs <= 0) return []
  const endMs = (shift.endedAt ?? new Date(nowMs)).getTime()
  const startMs = Math.max(shift.startedAt.getTime(), endMs - breakMs)
  return startMs < endMs ? [{ startMs, endMs }] : []
}

/** Worked millisecond slices for one shift, already break-excluded. */
export function workedIntervalsForShift(shift: ShiftHoursInput, now = new Date()): Interval[] {
  const nowMs = now.getTime()
  const endMs = (shift.endedAt ?? now).getTime()
  const startMs = shift.startedAt.getTime()
  if (endMs <= startMs) return []
  const breaks = resolveBreakIntervals(shift, nowMs)
  return subtractBreaks({ startMs, endMs }, breaks)
}

/**
 * Attribute worked/break ms of shifts onto Asia/Karachi calendar days.
 * Overnight shifts contribute to each day they overlap; each ms is counted once.
 */
export function rollupDailyWorkingHours(
  shifts: ShiftHoursInput[],
  options?: { fromDate?: string; toDate?: string; now?: Date },
): DayHoursSummary[] {
  const now = options?.now ?? new Date()
  const byDay = new Map<
    string,
    { workedMs: number; breakMs: number; shiftIds: Set<string> }
  >()

  const ensure = (date: string) => {
    let row = byDay.get(date)
    if (!row) {
      row = { workedMs: 0, breakMs: 0, shiftIds: new Set() }
      byDay.set(date, row)
    }
    return row
  }

  for (const shift of shifts) {
    const workParts = workedIntervalsForShift(shift, now)
    const breakParts = resolveBreakIntervals(shift, now.getTime())

    for (const part of workParts) {
      let cursor = part.startMs
      while (cursor < part.endMs) {
        const date = pakistanDateKey(new Date(cursor))
        const dayEnd = pakistanDayEndUtc(date).getTime()
        const sliceEnd = Math.min(part.endMs, dayEnd)
        const row = ensure(date)
        row.workedMs += sliceEnd - cursor
        row.shiftIds.add(shift.id)
        cursor = sliceEnd
      }
    }

    for (const part of breakParts) {
      let cursor = part.startMs
      while (cursor < part.endMs) {
        const date = pakistanDateKey(new Date(cursor))
        const dayEnd = pakistanDayEndUtc(date).getTime()
        const sliceEnd = Math.min(part.endMs, dayEnd)
        const row = ensure(date)
        row.breakMs += sliceEnd - cursor
        row.shiftIds.add(shift.id)
        cursor = sliceEnd
      }
    }
  }

  let keys = [...byDay.keys()].sort()
  if (options?.fromDate || options?.toDate) {
    const from = options.fromDate || keys[0]
    const to = options.toDate || keys[keys.length - 1]
    if (from && to) {
      const wanted = new Set(enumerateDayKeys(from, to))
      keys = keys.filter((k) => wanted.has(k))
      for (const k of wanted) {
        if (!byDay.has(k)) {
          byDay.set(k, { workedMs: 0, breakMs: 0, shiftIds: new Set() })
          keys.push(k)
        }
      }
      keys = [...new Set(keys)].sort()
    }
  }

  return keys.map((date) => {
    const row = byDay.get(date)!
    return {
      date,
      timezone: RIDER_HOURS_TIMEZONE,
      workedMs: row.workedMs,
      breakMs: row.breakMs,
      shiftCount: row.shiftIds.size,
      shiftIds: [...row.shiftIds],
    }
  })
}

export function summarizeHoursForDate(
  shifts: ShiftHoursInput[],
  dateKey: string,
  now = new Date(),
): DayHoursSummary {
  const all = rollupDailyWorkingHours(shifts, { fromDate: dateKey, toDate: dateKey, now })
  return (
    all[0] || {
      date: dateKey,
      timezone: RIDER_HOURS_TIMEZONE,
      workedMs: 0,
      breakMs: 0,
      shiftCount: 0,
      shiftIds: [],
    }
  )
}
