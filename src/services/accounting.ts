import { Prisma, type AccountType, type VoucherType } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { money } from './money.js'

type Tx = Prisma.TransactionClient

export function dec2(value: number | string | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(value).toDecimalPlaces(2)
}

export const SYSTEM_ACCOUNTS: Array<{
  code: string
  name: string
  type: AccountType
  description: string
}> = [
  { code: '1010', name: 'Cash on Hand', type: 'asset', description: 'Pharmacy counter & petty cash register' },
  { code: '1020', name: 'Main Bank Account', type: 'asset', description: 'Primary bank & card settlement account' },
  { code: '1110', name: 'Accounts Receivable (Khata)', type: 'asset', description: 'Customer credit / Khata balances' },
  { code: '1210', name: 'Merchandise Inventory', type: 'asset', description: 'Pharmacy stock received via GRN' },
  { code: '1220', name: 'Inter-Branch Transfer Clearing', type: 'asset', description: 'In-transit inventory between branches' },
  { code: '1230', name: 'Input Tax Credit', type: 'asset', description: 'Recoverable GST/input tax on supplier purchases' },
  { code: '2010', name: 'Accounts Payable (Suppliers)', type: 'liability', description: 'Supplier balances from purchase invoices' },
  { code: '2110', name: 'Output Tax Liability', type: 'liability', description: 'GST/sales tax collected on customer & POS sales' },
  { code: '3010', name: 'Owner Equity', type: 'equity', description: 'Capital & retained earnings' },
  { code: '4010', name: 'Pharmacy Sales', type: 'revenue', description: 'Retail, POS, Khata & delivery sales revenue' },
  { code: '4020', name: 'Sales Returns & Allowances', type: 'revenue', description: 'Contra-revenue for customer returns' },
  { code: '5010', name: 'Cost of Goods Sold', type: 'expense', description: 'Direct inventory cost' },
  { code: '5110', name: 'Operating Expenses', type: 'expense', description: 'General pharmacy operating expenses' },
  { code: '5120', name: 'Rent & Utilities', type: 'expense', description: 'Store rent, electricity & internet' },
  { code: '5130', name: 'Staff Salaries', type: 'expense', description: 'Pharmacist & counter staff payroll' },
  { code: '5140', name: 'Inventory Shrinkage & Adjustments', type: 'expense', description: 'Damaged, expired & manual stock adjustments' },
  { code: '5150', name: 'Tax Adjustments', type: 'expense', description: 'Manual tax write-offs & adjustments' },
]

export const DEFAULT_EXPENSE_CATEGORIES = [
  { name: 'Rent & Utilities', description: 'Branch rent, electricity, water & internet' },
  { name: 'Staff Salaries', description: 'Pharmacist, cashier & rider wages' },
  { name: 'Packaging & Supplies', description: 'Bags, labels, thermal rolls & consumables' },
  { name: 'Delivery & Fuel', description: 'Rider fuel & courier charges' },
  { name: 'Maintenance & Misc', description: 'Repairs, cleaning & general expenses' },
]

export async function ensureDefaultAccounts(tx: Tx, storeId: string) {
  for (const acc of SYSTEM_ACCOUNTS) {
    await tx.account.upsert({
      where: { storeId_code: { storeId, code: acc.code } },
      update: {},
      create: {
        storeId,
        code: acc.code,
        name: acc.name,
        type: acc.type,
        description: acc.description,
        isSystem: true,
        active: true,
      },
    })
  }
  for (const cat of DEFAULT_EXPENSE_CATEGORIES) {
    await tx.expenseCategory.upsert({
      where: { storeId_name: { storeId, name: cat.name } },
      update: {},
      create: { storeId, name: cat.name, description: cat.description, active: true },
    })
  }
  const rows = await tx.account.findMany({ where: { storeId } })
  return new Map(rows.map((r) => [r.code, r]))
}

export interface JournalLineInput {
  accountId: string
  debit: number | string | Prisma.Decimal
  credit: number | string | Prisma.Decimal
  memo?: string
}

export async function postJournalEntry(
  tx: Tx,
  input: {
    storeId: string
    voucherType: VoucherType
    entryDate?: Date
    reference?: string
    description: string
    sourceType?: string
    sourceId?: string
    idempotencyKey?: string
    createdById?: string
    lines: JournalLineInput[]
  },
) {
  if (input.idempotencyKey) {
    const existing = await tx.journalEntry.findUnique({
      where: { idempotencyKey: input.idempotencyKey },
      include: { lines: { include: { account: true } } },
    })
    if (existing) return { entry: existing, repeated: true }
  }

  if (!input.lines || input.lines.length < 2) {
    throw new HttpError(400, 'Journal entry requires at least two lines')
  }

  let totalDebit = new Prisma.Decimal(0)
  let totalCredit = new Prisma.Decimal(0)

  const normalizedLines = input.lines.map((l) => {
    const debit = dec2(l.debit)
    const credit = dec2(l.credit)
    if (debit.lt(0) || credit.lt(0)) {
      throw new HttpError(400, 'Debit and credit amounts cannot be negative')
    }
    if (debit.eq(0) && credit.eq(0)) {
      throw new HttpError(400, 'Each journal line must have a positive debit or credit')
    }
    if (debit.gt(0) && credit.gt(0)) {
      throw new HttpError(400, 'A single line cannot have both debit and credit')
    }
    totalDebit = totalDebit.plus(debit)
    totalCredit = totalCredit.plus(credit)
    return {
      accountId: l.accountId,
      debit,
      credit,
      memo: (l.memo ?? '').trim(),
    }
  })

  if (totalDebit.lte(0) || !totalDebit.equals(totalCredit)) {
    throw new HttpError(
      400,
      `Unbalanced journal entry: Debit (${totalDebit.toFixed(2)}) must equal Credit (${totalCredit.toFixed(2)})`,
    )
  }

  const uniqueAccIds = [...new Set(normalizedLines.map((l) => l.accountId))]
  const accounts = await tx.account.findMany({
    where: { id: { in: uniqueAccIds }, storeId: input.storeId },
    select: { id: true, active: true, name: true },
  })
  if (accounts.length !== uniqueAccIds.length) {
    throw new HttpError(400, 'One or more accounts do not belong to this branch')
  }
  const inactive = accounts.find((a) => !a.active)
  if (inactive) {
    throw new HttpError(400, `Account "${inactive.name}" is inactive`)
  }

  const count = await tx.journalEntry.count()
  const entryNumber = `JRN-${10000 + count + 1}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`

  const entry = await tx.journalEntry.create({
    data: {
      storeId: input.storeId,
      entryNumber,
      voucherType: input.voucherType,
      status: 'posted',
      entryDate: input.entryDate ?? new Date(),
      reference: (input.reference ?? '').trim(),
      description: input.description.trim(),
      sourceType: input.sourceType ?? '',
      sourceId: input.sourceId ?? '',
      idempotencyKey: input.idempotencyKey,
      createdById: input.createdById,
      lines: { create: normalizedLines },
    },
    include: { lines: { include: { account: true } } },
  })

  return { entry, repeated: false }
}

export async function reverseJournalEntry(
  tx: Tx,
  input: {
    storeId: string
    entryId: string
    userId: string
    reason: string
  },
) {
  const original = await tx.journalEntry.findUnique({
    where: { id: input.entryId },
    include: { lines: true, reversalOf: { select: { id: true } } },
  })
  if (!original || original.storeId !== input.storeId) {
    throw new HttpError(404, 'Journal entry not found')
  }
  if (original.status === 'reversed' || original.reversalOf) {
    throw new HttpError(409, 'This journal entry has already been reversed')
  }

  const count = await tx.journalEntry.count()
  const entryNumber = `REV-${10000 + count + 1}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`

  await tx.journalEntry.update({
    where: { id: original.id },
    data: { status: 'reversed' },
  })

  const reversal = await tx.journalEntry.create({
    data: {
      storeId: original.storeId,
      entryNumber,
      voucherType: original.voucherType,
      status: 'posted',
      entryDate: new Date(),
      reference: original.entryNumber,
      description: `Reversal of ${original.entryNumber}: ${input.reason}`,
      sourceType: 'reversal',
      sourceId: original.id,
      reversedEntryId: original.id,
      idempotencyKey: `rev:${original.id}`,
      createdById: input.userId,
      lines: {
        create: original.lines.map((l) => ({
          accountId: l.accountId,
          debit: l.credit,
          credit: l.debit,
          memo: `Reversal: ${l.memo || original.description}`,
        })),
      },
    },
    include: { lines: { include: { account: true } } },
  })

  return reversal
}

/* =========================== AUTO-POSTING HOOKS =========================== */

export async function postPosSaleJournal(
  tx: Tx,
  input: {
    storeId: string
    orderId: string
    orderNumber: string
    total: Prisma.Decimal
    taxAmount?: Prisma.Decimal
    paymentLabel: string
    isCreditSale: boolean
    userId: string
  },
) {
  if (input.total.lte(0)) return
  const map = await ensureDefaultAccounts(tx, input.storeId)
  const debitCode = input.isCreditSale ? '1110' : /cash/i.test(input.paymentLabel) ? '1010' : '1020'
  const debitAcc = map.get(debitCode)
  const salesAcc = map.get('4010')
  const taxAcc = map.get('2110')
  if (!debitAcc || !salesAcc) return

  const taxDec = input.taxAmount && input.taxAmount.gt(0) && input.taxAmount.lt(input.total) ? dec2(input.taxAmount) : dec2(0)
  const netSalesDec = dec2(input.total.sub(taxDec))

  const lines: Array<{ accountId: string; debit: number | Prisma.Decimal; credit: number | Prisma.Decimal; memo: string }> = [
    { accountId: debitAcc.id, debit: input.total, credit: 0, memo: input.paymentLabel },
    { accountId: salesAcc.id, debit: 0, credit: netSalesDec, memo: `Sale ${input.orderNumber}` },
  ]
  if (taxDec.gt(0) && taxAcc) {
    lines.push({ accountId: taxAcc.id, debit: 0, credit: taxDec, memo: `Output Tax ${input.orderNumber}` })
  }

  await postJournalEntry(tx, {
    storeId: input.storeId,
    voucherType: 'auto_pos',
    reference: input.orderNumber,
    description: `POS sale ${input.orderNumber} (${input.paymentLabel})`,
    sourceType: 'order',
    sourceId: input.orderId,
    idempotencyKey: `pos-sale:${input.orderId}`,
    createdById: input.userId,
    lines,
  })
}

export async function postSalesReturnJournal(
  tx: Tx,
  input: {
    storeId: string
    returnId: string
    returnNumber: string
    orderNumber: string
    refundAmount: Prisma.Decimal
    taxAmount?: Prisma.Decimal
    creditedToKhata: boolean
    userId: string
  },
) {
  if (input.refundAmount.lte(0)) return
  const map = await ensureDefaultAccounts(tx, input.storeId)
  const returnsAcc = map.get('4020')
  const creditAcc = map.get(input.creditedToKhata ? '1110' : '1010')
  const taxAcc = map.get('2110')
  if (!returnsAcc || !creditAcc) return

  const taxDec =
    input.taxAmount && input.taxAmount.gt(0) && input.taxAmount.lte(input.refundAmount) ? dec2(input.taxAmount) : dec2(0)
  const netReturnDec = dec2(input.refundAmount.sub(taxDec))

  const lines: Array<{ accountId: string; debit: number | Prisma.Decimal; credit: number | Prisma.Decimal; memo: string }> = []
  if (netReturnDec.gt(0)) {
    lines.push({ accountId: returnsAcc.id, debit: netReturnDec, credit: 0, memo: input.orderNumber })
  }
  if (taxDec.gt(0) && taxAcc) {
    lines.push({ accountId: taxAcc.id, debit: taxDec, credit: 0, memo: `Reverse Output Tax ${input.returnNumber}` })
  }
  lines.push({
    accountId: creditAcc.id,
    debit: 0,
    credit: input.refundAmount,
    memo: input.creditedToKhata ? 'Khata credit' : 'Cash refund',
  })

  await postJournalEntry(tx, {
    storeId: input.storeId,
    voucherType: 'auto_return',
    reference: input.returnNumber,
    description: `Sales return ${input.returnNumber} for ${input.orderNumber}`,
    sourceType: 'sales_return',
    sourceId: input.returnId,
    idempotencyKey: `sales-return:${input.returnId}`,
    createdById: input.userId,
    lines,
  })
}

export async function postKhataPaymentJournal(
  tx: Tx,
  input: {
    storeId: string
    entryId: string
    receiptNumber: string
    customerName: string
    amount: Prisma.Decimal
    paymentMethod: string
    userId: string
  },
) {
  if (input.amount.lte(0)) return
  const map = await ensureDefaultAccounts(tx, input.storeId)
  const debitAcc = map.get(input.paymentMethod === 'Cash' ? '1010' : '1020')
  const arAcc = map.get('1110')
  if (!debitAcc || !arAcc) return

  await postJournalEntry(tx, {
    storeId: input.storeId,
    voucherType: 'auto_khata_payment',
    reference: input.receiptNumber,
    description: `Khata recovery ${input.receiptNumber} from ${input.customerName} (${input.paymentMethod})`,
    sourceType: 'khata_payment',
    sourceId: input.entryId,
    idempotencyKey: `khata-pay:${input.entryId}`,
    createdById: input.userId,
    lines: [
      { accountId: debitAcc.id, debit: input.amount, credit: 0, memo: input.paymentMethod },
      { accountId: arAcc.id, debit: 0, credit: input.amount, memo: input.customerName },
    ],
  })
}

export async function postPurchaseReceiveJournal(
  tx: Tx,
  input: {
    storeId: string
    invoiceId: string
    invoiceNumber: string
    totalAmount: number
    taxAmount?: number
    userId: string
  },
) {
  const totalDec = dec2(input.totalAmount)
  const taxDec = input.taxAmount && input.taxAmount > 0 ? dec2(input.taxAmount) : dec2(0)
  const payableDec = dec2(totalDec.add(taxDec))
  if (payableDec.lte(0)) return
  const map = await ensureDefaultAccounts(tx, input.storeId)
  const invAcc = map.get('1210')
  const taxAcc = map.get('1230')
  const apAcc = map.get('2010')
  if (!invAcc || !apAcc) return

  const lines: Array<{ accountId: string; debit: number | Prisma.Decimal; credit: number | Prisma.Decimal; memo: string }> = [
    { accountId: invAcc.id, debit: totalDec, credit: 0, memo: `Inventory ${input.invoiceNumber}` },
  ]
  if (taxDec.gt(0) && taxAcc) {
    lines.push({ accountId: taxAcc.id, debit: taxDec, credit: 0, memo: `Input Tax ${input.invoiceNumber}` })
  }
  lines.push({ accountId: apAcc.id, debit: 0, credit: payableDec, memo: `Payable ${input.invoiceNumber}` })

  await postJournalEntry(tx, {
    storeId: input.storeId,
    voucherType: 'auto_purchase',
    reference: input.invoiceNumber,
    description: `GRN received ${input.invoiceNumber}`,
    sourceType: 'purchase_invoice',
    sourceId: input.invoiceId,
    idempotencyKey: `grn-receive:${input.invoiceId}`,
    createdById: input.userId,
    lines,
  })
}

export async function postSupplierPaymentJournal(
  tx: Tx,
  input: {
    storeId: string
    paymentId: string
    invoiceNumber: string
    receiptRef: string
    amount: number
    userId: string
  },
) {
  const amtDec = dec2(input.amount)
  if (amtDec.lte(0)) return
  const map = await ensureDefaultAccounts(tx, input.storeId)
  const apAcc = map.get('2010')
  const cashAcc = map.get('1010')
  if (!apAcc || !cashAcc) return

  await postJournalEntry(tx, {
    storeId: input.storeId,
    voucherType: 'auto_supplier_payment',
    reference: input.receiptRef,
    description: `Supplier payment for ${input.invoiceNumber} (${input.receiptRef})`,
    sourceType: 'supplier_payment',
    sourceId: input.paymentId,
    idempotencyKey: `sup-pay:${input.paymentId}`,
    createdById: input.userId,
    lines: [
      { accountId: apAcc.id, debit: amtDec, credit: 0, memo: input.invoiceNumber },
      { accountId: cashAcc.id, debit: 0, credit: amtDec, memo: input.receiptRef },
    ],
  })
}

export async function postCodReconcileJournal(
  tx: Tx,
  input: {
    storeId: string
    submissionId: string
    amount: Prisma.Decimal
    userId: string
  },
) {
  if (input.amount.lte(0)) return
  const map = await ensureDefaultAccounts(tx, input.storeId)
  const cashAcc = map.get('1010')
  const salesAcc = map.get('4010')
  if (!cashAcc || !salesAcc) return

  await postJournalEntry(tx, {
    storeId: input.storeId,
    voucherType: 'auto_cod',
    reference: input.submissionId.slice(-8),
    description: `Rider COD cash reconciliation (${input.submissionId.slice(-8)})`,
    sourceType: 'cod_submission',
    sourceId: input.submissionId,
    idempotencyKey: `cod-recon:${input.submissionId}`,
    createdById: input.userId,
    lines: [
      { accountId: cashAcc.id, debit: input.amount, credit: 0, memo: 'COD cash received' },
      { accountId: salesAcc.id, debit: 0, credit: input.amount, memo: 'COD order revenue' },
    ],
  })
}

export async function postCogsJournal(
  tx: Tx,
  input: {
    storeId: string
    orderId: string
    orderNumber: string
    totalCost: Prisma.Decimal
    userId: string
  },
) {
  if (input.totalCost.lte(0)) return
  const map = await ensureDefaultAccounts(tx, input.storeId)
  const cogsAcc = map.get('5010')
  const invAcc = map.get('1210')
  if (!cogsAcc || !invAcc) return

  await postJournalEntry(tx, {
    storeId: input.storeId,
    voucherType: 'auto_pos',
    reference: input.orderNumber,
    description: `COGS for ${input.orderNumber}`,
    sourceType: 'order_cogs',
    sourceId: input.orderId,
    idempotencyKey: `pos-cogs:${input.orderId}`,
    createdById: input.userId,
    lines: [
      { accountId: cogsAcc.id, debit: input.totalCost, credit: 0, memo: 'FEFO batch cost' },
      { accountId: invAcc.id, debit: 0, credit: input.totalCost, memo: `Inventory out ${input.orderNumber}` },
    ],
  })
}

export async function postSalesReturnCogsJournal(
  tx: Tx,
  input: {
    storeId: string
    returnId: string
    returnNumber: string
    orderNumber: string
    totalCost: Prisma.Decimal
    userId: string
  },
) {
  if (input.totalCost.lte(0)) return
  const map = await ensureDefaultAccounts(tx, input.storeId)
  const invAcc = map.get('1210')
  const cogsAcc = map.get('5010')
  if (!invAcc || !cogsAcc) return

  await postJournalEntry(tx, {
    storeId: input.storeId,
    voucherType: 'auto_return',
    reference: input.returnNumber,
    description: `COGS reversal for ${input.returnNumber} (${input.orderNumber})`,
    sourceType: 'sales_return_cogs',
    sourceId: input.returnId,
    idempotencyKey: `return-cogs:${input.returnId}`,
    createdById: input.userId,
    lines: [
      { accountId: invAcc.id, debit: input.totalCost, credit: 0, memo: 'Restocked return cost' },
      { accountId: cogsAcc.id, debit: 0, credit: input.totalCost, memo: `COGS reversed ${input.returnNumber}` },
    ],
  })
}

export async function postTransferDispatchJournal(
  tx: Tx,
  input: {
    storeId: string
    transferId: string
    sku: string
    totalCost: Prisma.Decimal
    userId: string
  },
) {
  if (input.totalCost.lte(0)) return
  const map = await ensureDefaultAccounts(tx, input.storeId)
  const clearingAcc = map.get('1220')
  const invAcc = map.get('1210')
  if (!clearingAcc || !invAcc) return

  await postJournalEntry(tx, {
    storeId: input.storeId,
    voucherType: 'contra',
    reference: input.sku,
    description: `Stock transfer out (${input.sku})`,
    sourceType: 'transfer_out',
    sourceId: input.transferId,
    idempotencyKey: `trf-out:${input.transferId}`,
    createdById: input.userId,
    lines: [
      { accountId: clearingAcc.id, debit: input.totalCost, credit: 0, memo: 'In-transit transfer' },
      { accountId: invAcc.id, debit: 0, credit: input.totalCost, memo: input.sku },
    ],
  })
}

export async function postTransferReceiveJournal(
  tx: Tx,
  input: {
    storeId: string
    transferId: string
    sku: string
    totalCost: Prisma.Decimal
    userId: string
  },
) {
  if (input.totalCost.lte(0)) return
  const map = await ensureDefaultAccounts(tx, input.storeId)
  const invAcc = map.get('1210')
  const clearingAcc = map.get('1220')
  if (!invAcc || !clearingAcc) return

  await postJournalEntry(tx, {
    storeId: input.storeId,
    voucherType: 'contra',
    reference: input.sku,
    description: `Stock transfer received (${input.sku})`,
    sourceType: 'transfer_in',
    sourceId: input.transferId,
    idempotencyKey: `trf-in:${input.transferId}`,
    createdById: input.userId,
    lines: [
      { accountId: invAcc.id, debit: input.totalCost, credit: 0, memo: input.sku },
      { accountId: clearingAcc.id, debit: 0, credit: input.totalCost, memo: 'Transfer clearing settled' },
    ],
  })
}

export async function postStockAdjustmentJournal(
  tx: Tx,
  input: {
    storeId: string
    movementId: string
    productName: string
    reason: string
    totalCost: Prisma.Decimal
    isIncrease: boolean
    userId: string
  },
) {
  if (input.totalCost.lte(0)) return
  const map = await ensureDefaultAccounts(tx, input.storeId)
  const invAcc = map.get('1210')
  const adjAcc = map.get('5140')
  if (!invAcc || !adjAcc) return

  await postJournalEntry(tx, {
    storeId: input.storeId,
    voucherType: 'journal',
    reference: input.reason,
    description: `Inventory ${input.reason}: ${input.productName}`,
    sourceType: 'stock_adjustment',
    sourceId: input.movementId,
    idempotencyKey: `stock-adj:${input.movementId}`,
    createdById: input.userId,
    lines: input.isIncrease
      ? [
          { accountId: invAcc.id, debit: input.totalCost, credit: 0, memo: input.reason },
          { accountId: adjAcc.id, debit: 0, credit: input.totalCost, memo: input.productName },
        ]
      : [
          { accountId: adjAcc.id, debit: input.totalCost, credit: 0, memo: input.reason },
          { accountId: invAcc.id, debit: 0, credit: input.totalCost, memo: input.productName },
        ],
  })
}

export function normalBalanceSign(type: AccountType): 1 | -1 {
  return type === 'asset' || type === 'expense' ? 1 : -1
}

export function netAccountBalance(type: AccountType, debit: number, credit: number): number {
  const raw = normalBalanceSign(type) === 1 ? debit - credit : credit - debit
  return Math.round(raw * 100) / 100
}

export { money }
