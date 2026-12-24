import type { PaymentTxnStatus } from '@prisma/client'
import { HttpError } from '../lib/http.js'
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

/**
 * Authoritative DB-backed payment verification before completing delivery or collecting COD.
 * Never trusts client-supplied payment labels, status, or amounts.
 */
export function verifyOrderPaymentForDelivery(
  order: {
    paymentLabel: string
    paymentStatus: string
    paymentTransactionId?: string | null
    paymentTransaction?: { status: PaymentTxnStatus } | null
  },
  collectedAmount?: number,
): { mode: 'cod' | 'online_paid' } {
  if (order.paymentTransactionId) {
    if (!order.paymentTransaction) {
      throw new HttpError(
        409,
        'Payment transaction record is missing — cannot complete delivery',
        'PAYMENT_TRANSACTION_MISSING',
      )
    }
    if (order.paymentTransaction.status === 'succeeded') {
      if (collectedAmount != null) {
        throw new HttpError(
          400,
          'This order is already paid online — COD collection is not allowed',
          'COD_NOT_ALLOWED_ON_ONLINE',
        )
      }
      return { mode: 'online_paid' }
    }
    if (
      order.paymentTransaction.status === 'pending' ||
      order.paymentTransaction.status === 'processing'
    ) {
      throw new HttpError(
        409,
        'Online payment is still pending — cannot complete delivery or collect COD',
        'PAYMENT_PENDING',
      )
    }
    throw new HttpError(
      409,
      'Online payment failed — customer must complete payment before delivery',
      'PAYMENT_FAILED',
    )
  }

  if (!isCodPaymentLabel(order.paymentLabel)) {
    throw new HttpError(
      409,
      'Online payment transaction is missing — cannot verify payment for delivery',
      'PAYMENT_UNVERIFIED',
    )
  }

  return { mode: 'cod' }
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
