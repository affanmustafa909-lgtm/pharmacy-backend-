import { money } from './money.js'

/** Approved COD payment-label detectors (case-insensitive exact match after trim). */
const COD_LABELS = new Set(['cash on delivery', 'cod', 'cash'])

export function isCodPaymentLabel(paymentLabel: string): boolean {
  return COD_LABELS.has(String(paymentLabel ?? '').trim().toLowerCase())
}

export function amountsMatch(expected: number, collected: number, tolerance = 0.01): boolean {
  const cents = (value: number) => Math.round(value * 100)
  return Math.abs(cents(expected) - cents(collected)) <= Math.round(tolerance * 100)
}

export function codPayload(order: {
  paymentLabel: string
  paymentStatus?: string
  total: unknown
  codExpectedAmount?: unknown | null
  codCollectedAmount?: unknown | null
  codCollectedAt?: Date | null
  codCollectionNote?: string | null
}) {
  const isCod = isCodPaymentLabel(order.paymentLabel)
  if (!isCod) {
    return {
      isCod: false,
      expectedAmount: null as number | null,
      collectedAmount: null as number | null,
      collectedAt: null as string | null,
      note: '',
    }
  }
  const expected =
    order.codExpectedAmount != null ? money(order.codExpectedAmount as never) : money(order.total as never)
  return {
    isCod: true,
    expectedAmount: expected,
    collectedAmount:
      order.codCollectedAmount != null ? money(order.codCollectedAmount as never) : null,
    collectedAt: order.codCollectedAt ? order.codCollectedAt.toISOString() : null,
    note: order.codCollectionNote ?? '',
  }
}
