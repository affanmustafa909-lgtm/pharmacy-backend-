import assert from 'node:assert/strict'
import test from 'node:test'
import { calculateAcceptanceRate } from './riderOffers.js'
import { reconcilePayoutAmount } from './riderEarnings.js'

test('acceptance rate excludes cancelled pending and reassigned offers', () => {
  const rate = calculateAcceptanceRate([
    { status: 'accepted' },
    { status: 'rejected' },
    { status: 'expired' },
    { status: 'cancelled' },
    { status: 'reassigned' },
    { status: 'pending' },
  ])
  assert.equal(rate, 33.3)
})

test('acceptance rate returns null for no actionable offers', () => {
  assert.equal(calculateAcceptanceRate([{ status: 'pending' }, { status: 'cancelled' }]), null)
})

test('payout reconciliation uses exact decimal cents', () => {
  assert.equal(reconcilePayoutAmount(['10.10', '20.20'], 30.30), true)
  assert.equal(reconcilePayoutAmount(['10.10', '20.20'], 30.31), false)
  assert.equal(reconcilePayoutAmount(['0.01'], 0), false)
})
