import assert from 'node:assert/strict'
import test from 'node:test'
import { canApproveCodSettlement, canCreateCodSettlement, sameCodSettlementAmounts, type CodSettlementAmounts } from './codSettlementPolicy.js'

const amounts: CodSettlementAmounts = {
  expectedCod: 500, collectedCod: 500, submittedCash: 500, reconciledCash: 0,
  remainingCash: 0, discrepancyTotal: 0, orderCount: 2,
}

test('creation requires all collected cash to be submitted and permits pending review', () => {
  assert.equal(canCreateCodSettlement(amounts), true)
  assert.equal(canCreateCodSettlement({ ...amounts, submittedCash: 400, remainingCash: 100 }), false)
  assert.equal(canCreateCodSettlement({ ...amounts, submittedCash: 501 }), false)
})

test('approval requires every submission to be reconciled and matched', () => {
  assert.equal(canApproveCodSettlement(amounts, 1, 0), false)
  const matched = { ...amounts, reconciledCash: 500 }
  assert.equal(canApproveCodSettlement(matched, 0, 0), true)
  assert.equal(canApproveCodSettlement(matched, 0, 2), false)
  assert.equal(canApproveCodSettlement({ ...matched, reconciledCash: 490, discrepancyTotal: -10 }, 0, 1), false)
  assert.equal(canApproveCodSettlement({ ...matched, submittedCash: 400, remainingCash: 100 }, 0, 0), false)
})

test('snapshot comparison includes reconciliation changes and cent precision', () => {
  assert.equal(sameCodSettlementAmounts(amounts, { ...amounts }), true)
  assert.equal(sameCodSettlementAmounts(amounts, { ...amounts, reconciledCash: 500 }), false)
  assert.equal(sameCodSettlementAmounts(amounts, { ...amounts, orderCount: 3 }), false)
  assert.equal(sameCodSettlementAmounts(amounts, { ...amounts, submittedCash: 499.99 }), false)
})
