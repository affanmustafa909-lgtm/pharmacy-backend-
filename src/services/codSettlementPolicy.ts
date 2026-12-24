export type CodSettlementAmounts = {
  expectedCod: number
  collectedCod: number
  submittedCash: number
  reconciledCash: number
  remainingCash: number
  discrepancyTotal: number
  orderCount: number
}

const cents = (amount: number) => Math.round(amount * 100)

export function canCreateCodSettlement(amounts: CodSettlementAmounts) {
  return cents(amounts.remainingCash) === 0 && cents(amounts.submittedCash) === cents(amounts.collectedCod)
}

export function canApproveCodSettlement(
  amounts: CodSettlementAmounts,
  pendingSubmissionCount: number,
  unmatchedSubmissionCount: number,
) {
  return canCreateCodSettlement(amounts) && pendingSubmissionCount === 0 && unmatchedSubmissionCount === 0 &&
    cents(amounts.reconciledCash) === cents(amounts.collectedCod) && cents(amounts.discrepancyTotal) === 0
}

export function sameCodSettlementAmounts(a: CodSettlementAmounts, b: CodSettlementAmounts) {
  return a.orderCount === b.orderCount &&
    (['expectedCod', 'collectedCod', 'submittedCash', 'reconciledCash', 'remainingCash', 'discrepancyTotal'] as const)
      .every((key) => cents(a[key]) === cents(b[key]))
}
