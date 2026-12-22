import { Prisma, type AccountType } from '@prisma/client'
import { Router } from 'express'
import { z } from 'zod'
import type { AuthUser } from '../lib/auth.js'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import {
  dec2,
  ensureDefaultAccounts,
  netAccountBalance,
  postJournalEntry,
  reverseJournalEntry,
} from '../services/accounting.js'
import { money } from '../services/money.js'
import { accessibleStoreIds, assertStoreAccess, writeAudit } from '../services/permissions.js'

export const accountingRouter = Router()
accountingRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

const ALLOWED_FINANCE_ROLES = ['OWNER', 'STORE_MANAGER', 'PHARMACIST'] as const

function zodError(err: unknown) {
  return err instanceof z.ZodError ? new HttpError(400, err.issues[0]?.message || 'Invalid request') : err
}

function assertFinanceWrite(user: AuthUser, deskRole?: string) {
  if (user.role === 'ADMIN') return
  if (deskRole === 'OWNER' || deskRole === 'STORE_MANAGER') return
  throw new HttpError(403, 'Finance modifications require Owner or Store Manager access')
}

async function resolveStoreId(user: AuthUser, rawStoreId?: string): Promise<string> {
  const s = (rawStoreId ?? '').trim()
  if (s) {
    await assertStoreAccess(user, s)
    return s
  }
  const allowed = await accessibleStoreIds(user)
  if (allowed !== null) {
    if (allowed.length === 0) {
      throw new HttpError(403, 'No pharmacy branch is assigned to this account')
    }
    return allowed[0]
  }
  const first = await prisma.store.findFirst({ orderBy: { createdAt: 'asc' }, select: { id: true } })
  if (!first) throw new HttpError(404, 'No pharmacy branch found')
  return first.id
}

function parseRange(fromStr?: string, toStr?: string) {
  const from = fromStr ? new Date(fromStr) : undefined
  const to = toStr ? new Date(toStr) : undefined
  if (from && Number.isNaN(from.getTime())) throw new HttpError(400, 'Invalid start date')
  if (to && Number.isNaN(to.getTime())) throw new HttpError(400, 'Invalid end date')
  if (to) to.setHours(23, 59, 59, 999)
  return { from, to }
}

/* =========================== A. ACCOUNTING HUB =========================== */

accountingRouter.get('/hub', async (req, res, next) => {
  try {
    const storeId = await resolveStoreId(req.user!, String(req.query.storeId ?? ''))
    const { from, to } = parseRange(
      req.query.from ? String(req.query.from) : undefined,
      req.query.to ? String(req.query.to) : undefined,
    )

    await prisma.$transaction((tx) => ensureDefaultAccounts(tx, storeId))

    const [accounts, lines, recentJournals, shifts] = await Promise.all([
      prisma.account.findMany({ where: { storeId }, orderBy: { code: 'asc' } }),
      prisma.journalLine.findMany({
        where: {
          entry: {
            storeId,
            ...(from || to ? { entryDate: { gte: from, lte: to } } : {}),
          },
        },
        include: { entry: { select: { entryDate: true, status: true } } },
      }),
      prisma.journalEntry.findMany({
        where: {
          storeId,
          ...(from || to ? { entryDate: { gte: from, lte: to } } : {}),
        },
        include: { lines: { include: { account: { select: { code: true, name: true, type: true } } } } },
        orderBy: [{ entryDate: 'desc' }, { createdAt: 'desc' }],
        take: 15,
      }),
      prisma.cashShift.findMany({
        where: { storeId },
        orderBy: { openedAt: 'desc' },
        take: 5,
      }),
    ])

    const totalsByAcc = new Map<string, { debit: number; credit: number }>()
    let totalDebit = 0
    let totalCredit = 0

    for (const l of lines) {
      const d = money(l.debit)
      const c = money(l.credit)
      totalDebit += d
      totalCredit += c
      const cur = totalsByAcc.get(l.accountId) ?? { debit: 0, credit: 0 }
      cur.debit += d
      cur.credit += c
      totalsByAcc.set(l.accountId, cur)
    }

    let cashBalance = 0
    let bankBalance = 0
    let receivablesBalance = 0
    let payablesBalance = 0
    let revenueTotal = 0
    let expenseTotal = 0

    const accountSummaries = accounts.map((acc) => {
      const agg = totalsByAcc.get(acc.id) ?? { debit: 0, credit: 0 }
      const bal = netAccountBalance(acc.type, agg.debit, agg.credit)
      if (acc.code === '1010') cashBalance = bal
      else if (acc.code.startsWith('102')) bankBalance += bal
      else if (acc.code === '1110') receivablesBalance = bal
      else if (acc.code === '2010') payablesBalance = bal
      if (acc.type === 'revenue') revenueTotal += bal
      if (acc.type === 'expense') expenseTotal += bal
      return {
        id: acc.id,
        code: acc.code,
        name: acc.name,
        type: acc.type,
        debit: Math.round(agg.debit * 100) / 100,
        credit: Math.round(agg.credit * 100) / 100,
        balance: bal,
      }
    })

    res.json({
      storeId,
      summary: {
        cashBalance: Math.round(cashBalance * 100) / 100,
        bankBalance: Math.round(bankBalance * 100) / 100,
        receivablesBalance: Math.round(receivablesBalance * 100) / 100,
        payablesBalance: Math.round(payablesBalance * 100) / 100,
        revenueTotal: Math.round(revenueTotal * 100) / 100,
        expenseTotal: Math.round(expenseTotal * 100) / 100,
        netProfit: Math.round((revenueTotal - expenseTotal) * 100) / 100,
        totalDebit: Math.round(totalDebit * 100) / 100,
        totalCredit: Math.round(totalCredit * 100) / 100,
      },
      accountSummaries,
      recentJournals: recentJournals.map((j) => ({
        id: j.id,
        entryNumber: j.entryNumber,
        voucherType: j.voucherType,
        status: j.status,
        entryDate: j.entryDate.toISOString(),
        reference: j.reference,
        description: j.description,
        totalDebit: Math.round(j.lines.reduce((s, l) => s + money(l.debit), 0) * 100) / 100,
        lines: j.lines.map((l) => ({
          id: l.id,
          accountCode: l.account.code,
          accountName: l.account.name,
          debit: money(l.debit),
          credit: money(l.credit),
          memo: l.memo,
        })),
      })),
      recentShifts: shifts.map((s) => ({
        id: s.id,
        status: s.status,
        openingCash: money(s.openingCash),
        expectedCash: money(s.expectedCash),
        countedCash: s.countedCash != null ? money(s.countedCash) : null,
        variance: s.variance != null ? money(s.variance) : null,
        openedAt: s.openedAt.toISOString(),
      })),
    })
  } catch (error) {
    next(error)
  }
})


/* ========================== B. CHART OF ACCOUNTS ========================== */

accountingRouter.get('/accounts', async (req, res, next) => {
  try {
    const storeId = await resolveStoreId(req.user!, String(req.query.storeId ?? ''))
    const typeFilter = String(req.query.type ?? '').trim() as AccountType | ''
    const q = String(req.query.q ?? '').trim()

    await prisma.$transaction((tx) => ensureDefaultAccounts(tx, storeId))

    const accounts = await prisma.account.findMany({
      where: {
        storeId,
        ...(typeFilter ? { type: typeFilter } : {}),
        ...(q
          ? {
              OR: [
                { code: { contains: q, mode: 'insensitive' } },
                { name: { contains: q, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      include: {
        parent: { select: { id: true, code: true, name: true } },
        _count: { select: { lines: true, expenses: true } },
      },
      orderBy: { code: 'asc' },
    })

    const lineAggs = await prisma.journalLine.groupBy({
      by: ['accountId'],
      where: { entry: { storeId } },
      _sum: { debit: true, credit: true },
    })
    const aggMap = new Map(lineAggs.map((a) => [a.accountId, { d: money(a._sum.debit), c: money(a._sum.credit) }]))

    res.json({
      items: accounts.map((a) => {
        const agg = aggMap.get(a.id) ?? { d: 0, c: 0 }
        return {
          id: a.id,
          storeId: a.storeId,
          code: a.code,
          name: a.name,
          type: a.type,
          parentId: a.parentId,
          parentName: a.parent ? `${a.parent.code} · ${a.parent.name}` : null,
          description: a.description,
          isSystem: a.isSystem,
          active: a.active,
          txCount: a._count.lines + a._count.expenses,
          debitTotal: agg.d,
          creditTotal: agg.c,
          balance: netAccountBalance(a.type, agg.d, agg.c),
        }
      }),
    })
  } catch (error) {
    next(error)
  }
})


accountingRouter.post('/accounts', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        code: z.string().trim().min(2).max(24),
        name: z.string().trim().min(2).max(120),
        type: z.enum(['asset', 'liability', 'equity', 'revenue', 'expense']),
        parentId: z.string().optional().nullable(),
        description: z.string().trim().max(240).default(''),
      })
      .parse(req.body)

    const access = await assertStoreAccess(req.user!, body.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    if (body.parentId) {
      const parent = await prisma.account.findUnique({ where: { id: body.parentId } })
      if (!parent || parent.storeId !== body.storeId) throw new HttpError(400, 'Invalid parent account')
    }

    const created = await prisma.account.create({
      data: {
        storeId: body.storeId,
        code: body.code,
        name: body.name,
        type: body.type,
        parentId: body.parentId || null,
        description: body.description,
        isSystem: false,
        active: true,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: body.storeId,
      action: 'accounting.account_created',
      detail: `Created GL account ${created.code} · ${created.name} (${created.type})`,
      meta: { accountId: created.id, code: created.code },
    }).catch(() => undefined)

    res.status(201).json({ item: created })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      next(new HttpError(409, 'An account with this code already exists in this branch'))
      return
    }
    next(zodError(error))
  }
})

accountingRouter.patch('/accounts/:id', async (req, res, next) => {
  try {
    const body = z
      .object({
        name: z.string().trim().min(2).max(120).optional(),
        description: z.string().trim().max(240).optional(),
        active: z.boolean().optional(),
        parentId: z.string().nullable().optional(),
      })
      .parse(req.body)

    const existing = await prisma.account.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Account not found')
    const access = await assertStoreAccess(req.user!, existing.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    if (existing.isSystem && body.active === false) {
      throw new HttpError(400, 'System default accounts cannot be deactivated')
    }

    const updated = await prisma.account.update({
      where: { id: existing.id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.active !== undefined ? { active: body.active } : {}),
        ...(body.parentId !== undefined ? { parentId: body.parentId } : {}),
      },
    })
    res.json({ item: updated })
  } catch (error) {
    next(zodError(error))
  }
})

accountingRouter.delete('/accounts/:id', async (req, res, next) => {
  try {
    const existing = await prisma.account.findUnique({
      where: { id: req.params.id },
      include: { _count: { select: { lines: true, expenses: true, children: true } }, bankAccount: true },
    })
    if (!existing) throw new HttpError(404, 'Account not found')
    const access = await assertStoreAccess(req.user!, existing.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    if (existing.isSystem) throw new HttpError(400, 'System default accounts cannot be deleted')
    if (existing._count.lines > 0 || existing._count.expenses > 0 || existing.bankAccount) {
      throw new HttpError(409, 'Cannot delete an account with existing financial transactions')
    }
    if (existing._count.children > 0) {
      throw new HttpError(409, 'Reassign child accounts before deleting this parent account')
    }

    await prisma.account.delete({ where: { id: existing.id } })
    res.json({ deleted: true })
  } catch (error) {
    next(error)
  }
})

accountingRouter.get('/accounts/:id/ledger', async (req, res, next) => {
  try {
    const account = await prisma.account.findUnique({ where: { id: req.params.id } })
    if (!account) throw new HttpError(404, 'Account not found')
    await assertStoreAccess(req.user!, account.storeId)

    const { from, to } = parseRange(
      req.query.from ? String(req.query.from) : undefined,
      req.query.to ? String(req.query.to) : undefined,
    )

    let openingBalance = 0
    if (from) {
      const prior = await prisma.journalLine.aggregate({
        where: { accountId: account.id, entry: { entryDate: { lt: from } } },
        _sum: { debit: true, credit: true },
      })
      openingBalance = netAccountBalance(account.type, money(prior._sum.debit), money(prior._sum.credit))
    }

    const lines = await prisma.journalLine.findMany({
      where: {
        accountId: account.id,
        ...(from || to ? { entry: { entryDate: { gte: from, lte: to } } } : {}),
      },
      include: { entry: true },
      orderBy: [{ entry: { entryDate: 'asc' } }, { id: 'asc' }],
    })

    let running = openingBalance
    const rows = lines.map((l) => {
      const d = money(l.debit)
      const c = money(l.credit)
      running = Math.round((running + netAccountBalance(account.type, d, c)) * 100) / 100
      return {
        id: l.id,
        entryId: l.entryId,
        entryNumber: l.entry.entryNumber,
        voucherType: l.entry.voucherType,
        status: l.entry.status,
        entryDate: l.entry.entryDate.toISOString(),
        reference: l.entry.reference,
        description: l.memo || l.entry.description,
        debit: d,
        credit: c,
        balanceAfter: running,
      }
    })

    res.json({
      account,
      openingBalance,
      closingBalance: running,
      rows,
    })
  } catch (error) {
    next(error)
  }
})


/* =========================== C. CASH MANAGEMENT =========================== */

accountingRouter.get('/cash', async (req, res, next) => {
  try {
    const storeId = await resolveStoreId(req.user!, String(req.query.storeId ?? ''))
    const { from, to } = parseRange(
      req.query.from ? String(req.query.from) : undefined,
      req.query.to ? String(req.query.to) : undefined,
    )

    const map = await prisma.$transaction((tx) => ensureDefaultAccounts(tx, storeId))
    const cashAcc = map.get('1010')!

    const [lines, shifts, counterAccounts] = await Promise.all([
      prisma.journalLine.findMany({
        where: {
          accountId: cashAcc.id,
          ...(from || to ? { entry: { entryDate: { gte: from, lte: to } } } : {}),
        },
        include: { entry: true },
        orderBy: [{ entry: { entryDate: 'desc' } }, { id: 'desc' }],
        take: 200,
      }),
      prisma.cashShift.findMany({
        where: { storeId },
        orderBy: { openedAt: 'desc' },
        take: 15,
      }),
      prisma.account.findMany({
        where: { storeId, active: true, id: { not: cashAcc.id } },
        orderBy: { code: 'asc' },
      }),
    ])

    const allAgg = await prisma.journalLine.aggregate({
      where: { accountId: cashAcc.id },
      _sum: { debit: true, credit: true },
    })

    const inflows = lines.reduce((s, l) => s + money(l.debit), 0)
    const outflows = lines.reduce((s, l) => s + money(l.credit), 0)

    res.json({
      cashAccount: cashAcc,
      currentBalance: netAccountBalance('asset', money(allAgg._sum.debit), money(allAgg._sum.credit)),
      periodInflows: Math.round(inflows * 100) / 100,
      periodOutflows: Math.round(outflows * 100) / 100,
      counterAccounts: counterAccounts.map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type })),
      transactions: lines.map((l) => ({
        id: l.id,
        entryId: l.entryId,
        entryNumber: l.entry.entryNumber,
        voucherType: l.entry.voucherType,
        status: l.entry.status,
        entryDate: l.entry.entryDate.toISOString(),
        reference: l.entry.reference,
        description: l.memo || l.entry.description,
        inflow: money(l.debit),
        outflow: money(l.credit),
      })),
      shifts: shifts.map((s) => ({
        id: s.id,
        status: s.status,
        openingCash: money(s.openingCash),
        cashSales: money(s.cashSales),
        refundsTotal: money(s.refundsTotal),
        expectedCash: money(s.expectedCash),
        countedCash: s.countedCash != null ? money(s.countedCash) : null,
        variance: s.variance != null ? money(s.variance) : null,
        openedAt: s.openedAt.toISOString(),
        closedAt: s.closedAt?.toISOString() ?? null,
      })),
    })
  } catch (error) {
    next(error)
  }
})


accountingRouter.post('/cash/transactions', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        kind: z.enum(['receipt', 'payment', 'adjustment_in', 'adjustment_out']),
        counterAccountId: z.string().min(1),
        amount: z.coerce.number().positive().max(50_000_000),
        reference: z.string().trim().max(80).default(''),
        description: z.string().trim().min(3).max(240),
        requestId: z.string().trim().min(6).max(80).optional(),
      })
      .parse(req.body)

    const access = await assertStoreAccess(req.user!, body.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    const result = await prisma.$transaction(
      async (tx) => {
        const map = await ensureDefaultAccounts(tx, body.storeId)
        const cashAcc = map.get('1010')!
        const amt = dec2(body.amount)
        const isInflow = body.kind === 'receipt' || body.kind === 'adjustment_in'

        return postJournalEntry(tx, {
          storeId: body.storeId,
          voucherType: body.kind === 'receipt' ? 'receipt' : body.kind === 'payment' ? 'payment' : 'journal',
          reference: body.reference,
          description: body.description,
          sourceType: 'cash_tx',
          idempotencyKey: body.requestId ? `cash:${body.requestId}` : undefined,
          createdById: req.user!.id,
          lines: isInflow
            ? [
                { accountId: cashAcc.id, debit: amt, credit: 0, memo: body.description },
                { accountId: body.counterAccountId, debit: 0, credit: amt, memo: body.description },
              ]
            : [
                { accountId: body.counterAccountId, debit: amt, credit: 0, memo: body.description },
                { accountId: cashAcc.id, debit: 0, credit: amt, memo: body.description },
              ],
        })
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    )

    if (!result.repeated) {
      await writeAudit({
        actorId: req.user!.id,
        storeId: body.storeId,
        action: `accounting.cash_${body.kind}`,
        detail: `${body.kind}: ${body.amount.toFixed(2)} (${body.description})`,
        meta: { entryId: result.entry.id, entryNumber: result.entry.entryNumber },
      }).catch(() => undefined)
    }

    res.status(result.repeated ? 200 : 201).json(result)
  } catch (error) {
    next(zodError(error))
  }
})

/* =========================== D. BANK MANAGEMENT =========================== */

accountingRouter.get('/banks', async (req, res, next) => {
  try {
    const storeId = await resolveStoreId(req.user!, String(req.query.storeId ?? ''))
    await prisma.$transaction((tx) => ensureDefaultAccounts(tx, storeId))

    const [banks, transactions] = await Promise.all([
      prisma.bankAccount.findMany({
        where: { storeId },
        include: { glAccount: { select: { code: true, name: true } } },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.bankTransaction.findMany({
        where: { storeId },
        include: { bankAccount: { select: { bankName: true, accountNumber: true } } },
        orderBy: [{ txDate: 'desc' }, { createdAt: 'desc' }],
        take: 150,
      }),
    ])

    const glAggs = await prisma.journalLine.groupBy({
      by: ['accountId'],
      where: { accountId: { in: banks.map((b) => b.accountId) } },
      _sum: { debit: true, credit: true },
    })
    const aggMap = new Map(glAggs.map((a) => [a.accountId, { d: money(a._sum.debit), c: money(a._sum.credit) }]))

    res.json({
      accounts: banks.map((b) => {
        const agg = aggMap.get(b.accountId) ?? { d: 0, c: 0 }
        const bal = Math.round((money(b.openingBalance) + agg.d - agg.c) * 100) / 100
        return {
          id: b.id,
          storeId: b.storeId,
          accountId: b.accountId,
          glCode: b.glAccount.code,
          bankName: b.bankName,
          accountTitle: b.accountTitle,
          accountNumber: b.accountNumber,
          branchCode: b.branchCode,
          openingBalance: money(b.openingBalance),
          currentBalance: bal,
          active: b.active,
        }
      }),
      transactions: transactions.map((t) => ({
        id: t.id,
        bankAccountId: t.bankAccountId,
        bankLabel: `${t.bankAccount.bankName} (${t.bankAccount.accountNumber})`,
        txType: t.txType,
        amount: money(t.amount),
        txDate: t.txDate.toISOString(),
        reference: t.reference,
        description: t.description,
        reconcileStatus: t.reconcileStatus,
        reconciledAt: t.reconciledAt?.toISOString() ?? null,
        journalEntryId: t.journalEntryId,
      })),
    })
  } catch (error) {
    next(error)
  }
})


accountingRouter.post('/banks', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        bankName: z.string().trim().min(2).max(100),
        accountTitle: z.string().trim().min(2).max(120),
        accountNumber: z.string().trim().min(4).max(40),
        branchCode: z.string().trim().max(24).default(''),
        openingBalance: z.coerce.number().min(0).max(100_000_000).default(0),
      })
      .parse(req.body)

    const access = await assertStoreAccess(req.user!, body.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    const created = await prisma.$transaction(async (tx) => {
      await ensureDefaultAccounts(tx, body.storeId)
      const count = await tx.bankAccount.count({ where: { storeId: body.storeId } })
      const glCode = `102${count + 1}`
      const glAcc = await tx.account.create({
        data: {
          storeId: body.storeId,
          code: glCode,
          name: `${body.bankName} (${body.accountNumber.slice(-4)})`,
          type: 'asset',
          description: `Bank account: ${body.accountTitle}`,
          isSystem: false,
          active: true,
        },
      })
      return tx.bankAccount.create({
        data: {
          storeId: body.storeId,
          accountId: glAcc.id,
          bankName: body.bankName,
          accountTitle: body.accountTitle,
          accountNumber: body.accountNumber,
          branchCode: body.branchCode,
          openingBalance: dec2(body.openingBalance),
        },
      })
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: body.storeId,
      action: 'accounting.bank_created',
      detail: `Added bank account ${body.bankName} (${body.accountNumber})`,
      meta: { bankAccountId: created.id },
    }).catch(() => undefined)

    res.status(201).json({ item: created })
  } catch (error) {
    next(zodError(error))
  }
})

accountingRouter.post('/banks/transactions', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        bankAccountId: z.string().min(1),
        targetBankAccountId: z.string().optional(),
        txType: z.enum(['deposit', 'withdrawal', 'transfer']),
        amount: z.coerce.number().positive().max(100_000_000),
        reference: z.string().trim().max(80).default(''),
        description: z.string().trim().min(3).max(240),
        requestId: z.string().trim().min(6).max(80).optional(),
      })
      .parse(req.body)

    const access = await assertStoreAccess(req.user!, body.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    if (body.requestId) {
      const existing = await prisma.bankTransaction.findUnique({ where: { idempotencyKey: body.requestId } })
      if (existing) {
        res.json({ item: existing, repeated: true })
        return
      }
    }

    const created = await prisma.$transaction(
      async (tx) => {
        const map = await ensureDefaultAccounts(tx, body.storeId)
        const cashAcc = map.get('1010')!
        const srcBank = await tx.bankAccount.findUnique({ where: { id: body.bankAccountId } })
        if (!srcBank || srcBank.storeId !== body.storeId) throw new HttpError(404, 'Bank account not found')

        const amt = dec2(body.amount)
        const now = new Date()

        if (body.txType === 'transfer') {
          if (!body.targetBankAccountId || body.targetBankAccountId === srcBank.id) {
            throw new HttpError(400, 'Select a different destination bank account')
          }
          const destBank = await tx.bankAccount.findUnique({ where: { id: body.targetBankAccountId } })
          if (!destBank || destBank.storeId !== body.storeId) throw new HttpError(404, 'Destination bank account not found')

          const j = await postJournalEntry(tx, {
            storeId: body.storeId,
            voucherType: 'contra',
            entryDate: now,
            reference: body.reference,
            description: `Bank transfer: ${srcBank.bankName} → ${destBank.bankName} (${body.description})`,
            sourceType: 'bank_transfer',
            idempotencyKey: body.requestId ? `btx:${body.requestId}` : undefined,
            createdById: req.user!.id,
            lines: [
              { accountId: destBank.accountId, debit: amt, credit: 0, memo: body.description },
              { accountId: srcBank.accountId, debit: 0, credit: amt, memo: body.description },
            ],
          })

          const outTx = await tx.bankTransaction.create({
            data: {
              bankAccountId: srcBank.id,
              storeId: body.storeId,
              txType: 'transfer_out',
              amount: amt,
              txDate: now,
              reference: body.reference,
              description: `Transfer to ${destBank.bankName}: ${body.description}`,
              journalEntryId: j.entry.id,
              idempotencyKey: body.requestId,
              createdById: req.user!.id,
            },
          })
          await tx.bankTransaction.create({
            data: {
              bankAccountId: destBank.id,
              storeId: body.storeId,
              txType: 'transfer_in',
              amount: amt,
              txDate: now,
              reference: body.reference,
              description: `Transfer from ${srcBank.bankName}: ${body.description}`,
              journalEntryId: j.entry.id,
              createdById: req.user!.id,
            },
          })
          return outTx
        }

        const isDeposit = body.txType === 'deposit'
        const j = await postJournalEntry(tx, {
          storeId: body.storeId,
          voucherType: 'contra',
          entryDate: now,
          reference: body.reference,
          description: `${isDeposit ? 'Bank deposit' : 'Bank withdrawal'}: ${srcBank.bankName} (${body.description})`,
          sourceType: 'bank_tx',
          idempotencyKey: body.requestId ? `btx:${body.requestId}` : undefined,
          createdById: req.user!.id,
          lines: isDeposit
            ? [
                { accountId: srcBank.accountId, debit: amt, credit: 0, memo: body.description },
                { accountId: cashAcc.id, debit: 0, credit: amt, memo: body.description },
              ]
            : [
                { accountId: cashAcc.id, debit: amt, credit: 0, memo: body.description },
                { accountId: srcBank.accountId, debit: 0, credit: amt, memo: body.description },
              ],
        })

        return tx.bankTransaction.create({
          data: {
            bankAccountId: srcBank.id,
            storeId: body.storeId,
            txType: isDeposit ? 'deposit' : 'withdrawal',
            amount: amt,
            txDate: now,
            reference: body.reference,
            description: body.description,
            journalEntryId: j.entry.id,
            idempotencyKey: body.requestId,
            createdById: req.user!.id,
          },
        })
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    )

    res.status(201).json({ item: created, repeated: false })
  } catch (error) {
    next(zodError(error))
  }
})

accountingRouter.patch('/banks/transactions/:id/reconcile', async (req, res, next) => {
  try {
    const body = z.object({ status: z.enum(['unmatched', 'matched', 'reconciled']) }).parse(req.body)
    const existing = await prisma.bankTransaction.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Bank transaction not found')

    const access = await assertStoreAccess(req.user!, existing.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    const updated = await prisma.bankTransaction.update({
      where: { id: existing.id },
      data: {
        reconcileStatus: body.status,
        reconciledAt: body.status === 'unmatched' ? null : new Date(),
        reconciledById: body.status === 'unmatched' ? null : req.user!.id,
      },
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: existing.storeId,
      action: 'accounting.bank_reconciled',
      detail: `Bank transaction ${existing.id} marked ${body.status}`,
      meta: { bankTxId: existing.id, status: body.status },
    }).catch(() => undefined)

    res.json({ item: updated })
  } catch (error) {
    next(zodError(error))
  }
})

/* ======================= E. RECEIVABLES & F. PAYABLES ======================= */

accountingRouter.get('/receivables', async (req, res, next) => {
  try {
    const storeId = await resolveStoreId(req.user!, String(req.query.storeId ?? ''))
    const map = await prisma.$transaction((tx) => ensureDefaultAccounts(tx, storeId))
    const arAcc = map.get('1110')!

    const [accounts, arAgg, recentEntries] = await Promise.all([
      prisma.customerCreditAccount.findMany({
        where: { storeId },
        orderBy: { currentBalance: 'desc' },
      }),
      prisma.journalLine.aggregate({ where: { accountId: arAcc.id }, _sum: { debit: true, credit: true } }),
      prisma.creditLedgerEntry.findMany({
        where: { storeId },
        include: { account: { select: { customerName: true, phone: true } } },
        orderBy: { occurredAt: 'desc' },
        take: 50,
      }),
    ])

    const totalReceivables = accounts.reduce((s, a) => s + money(a.currentBalance), 0)
    res.json({
      glAccount: arAcc,
      glBalance: netAccountBalance('asset', money(arAgg._sum.debit), money(arAgg._sum.credit)),
      totalReceivables: Math.round(totalReceivables * 100) / 100,
      accounts: accounts.map((a) => ({
        id: a.id,
        customerName: a.customerName,
        phone: a.phone,
        customerType: a.customerType,
        creditLimit: money(a.creditLimit),
        currentBalance: money(a.currentBalance),
        status: a.status,
        dueDays: a.dueDays,
        lastTransactionAt: a.lastTransactionAt?.toISOString() ?? null,
      })),
      recentEntries: recentEntries.map((e) => ({
        id: e.id,
        customerName: e.account.customerName,
        entryType: e.entryType,
        debit: money(e.debit),
        credit: money(e.credit),
        balanceAfter: money(e.balanceAfter),
        reference: e.receiptNumber || e.orderNumber || e.reference || '—',
        occurredAt: e.occurredAt.toISOString(),
      })),
    })
  } catch (error) {
    next(error)
  }
})


accountingRouter.get('/payables', async (req, res, next) => {
  try {
    const storeId = await resolveStoreId(req.user!, String(req.query.storeId ?? ''))
    const map = await prisma.$transaction((tx) => ensureDefaultAccounts(tx, storeId))
    const apAcc = map.get('2010')!

    const [invoices, apAgg] = await Promise.all([
      prisma.purchaseInvoice.findMany({
        where: { storeId, status: { not: 'cancelled' } },
        include: {
          supplier: { select: { id: true, name: true, contact: true } },
          lines: true,
          payments: { orderBy: { paidAt: 'desc' } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      prisma.journalLine.aggregate({ where: { accountId: apAcc.id }, _sum: { debit: true, credit: true } }),
    ])

    let totalPayable = 0
    const invoiceRows = invoices.map((inv) => {
      const total = inv.lines.reduce((s, l) => s + l.quantity * money(l.unitCost), 0)
      const paid = inv.payments.reduce((s, p) => s + money(p.amount), 0)
      const balance = Math.max(0, Math.round((total - paid) * 100) / 100)
      if (inv.status === 'received') totalPayable += balance
      return {
        id: inv.id,
        number: inv.number,
        status: inv.status,
        supplierId: inv.supplierId,
        supplierName: inv.supplier.name,
        supplierContact: inv.supplier.contact,
        total: Math.round(total * 100) / 100,
        paid: Math.round(paid * 100) / 100,
        balance,
        createdAt: inv.createdAt.toISOString(),
        receivedAt: inv.receivedAt?.toISOString() ?? null,
      }
    })

    res.json({
      glAccount: apAcc,
      glBalance: netAccountBalance('liability', money(apAgg._sum.debit), money(apAgg._sum.credit)),
      totalPayable: Math.round(totalPayable * 100) / 100,
      invoices: invoiceRows,
    })
  } catch (error) {
    next(error)
  }
})


/* ============================== G. EXPENSES ============================== */

accountingRouter.get('/expenses', async (req, res, next) => {
  try {
    const storeId = await resolveStoreId(req.user!, String(req.query.storeId ?? ''))
    const status = String(req.query.status ?? '').trim()
    const categoryId = String(req.query.categoryId ?? '').trim()
    const { from, to } = parseRange(
      req.query.from ? String(req.query.from) : undefined,
      req.query.to ? String(req.query.to) : undefined,
    )

    await prisma.$transaction((tx) => ensureDefaultAccounts(tx, storeId))

    const [categories, expenseAccounts, banks, expenses] = await Promise.all([
      prisma.expenseCategory.findMany({ where: { storeId, active: true }, orderBy: { name: 'asc' } }),
      prisma.account.findMany({ where: { storeId, type: 'expense', active: true }, orderBy: { code: 'asc' } }),
      prisma.bankAccount.findMany({ where: { storeId, active: true }, orderBy: { bankName: 'asc' } }),
      prisma.expense.findMany({
        where: {
          storeId,
          ...(status && status !== 'all' ? { status: status as 'draft' | 'approved' | 'paid' | 'rejected' } : {}),
          ...(categoryId ? { categoryId } : {}),
          ...(from || to ? { expenseDate: { gte: from, lte: to } } : {}),
        },
        include: {
          category: { select: { name: true } },
          expenseAccount: { select: { code: true, name: true } },
        },
        orderBy: [{ expenseDate: 'desc' }, { createdAt: 'desc' }],
        take: 200,
      }),
    ])

    const totalPaid = expenses.filter((e) => e.status === 'paid').reduce((s, e) => s + money(e.amount), 0)

    res.json({
      totalPaid: Math.round(totalPaid * 100) / 100,
      categories,
      expenseAccounts,
      banks,
      items: expenses.map((e) => ({
        id: e.id,
        expenseNumber: e.expenseNumber,
        categoryId: e.categoryId,
        categoryName: e.category.name,
        accountId: e.accountId,
        accountLabel: `${e.expenseAccount.code} · ${e.expenseAccount.name}`,
        paymentSource: e.paymentSource,
        bankAccountId: e.bankAccountId,
        amount: money(e.amount),
        expenseDate: e.expenseDate.toISOString(),
        reference: e.reference,
        description: e.description,
        attachmentUrl: e.attachmentUrl,
        status: e.status,
        paidAt: e.paidAt?.toISOString() ?? null,
        journalEntryId: e.journalEntryId,
      })),
    })
  } catch (error) {
    next(error)
  }
})


accountingRouter.post('/expenses/categories', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        name: z.string().trim().min(2).max(80),
        description: z.string().trim().max(200).default(''),
      })
      .parse(req.body)
    const access = await assertStoreAccess(req.user!, body.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    const cat = await prisma.expenseCategory.create({ data: body })
    res.status(201).json({ item: cat })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      next(new HttpError(409, 'Category already exists'))
      return
    }
    next(zodError(error))
  }
})

accountingRouter.post('/expenses', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        categoryId: z.string().min(1),
        accountId: z.string().min(1),
        paymentSource: z.enum(['Cash', 'Bank']).default('Cash'),
        bankAccountId: z.string().optional().nullable(),
        amount: z.coerce.number().positive().max(50_000_000),
        expenseDate: z.string().optional(),
        reference: z.string().trim().max(80).default(''),
        description: z.string().trim().min(3).max(240),
        attachmentUrl: z.string().trim().max(300).default(''),
        payNow: z.boolean().default(true),
        requestId: z.string().trim().min(6).max(80).optional(),
      })
      .parse(req.body)

    const access = await assertStoreAccess(req.user!, body.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    if (body.requestId) {
      const existing = await prisma.expense.findUnique({ where: { idempotencyKey: body.requestId } })
      if (existing) {
        res.json({ item: existing, repeated: true })
        return
      }
    }

    const expDate = body.expenseDate ? new Date(body.expenseDate) : new Date()
    if (Number.isNaN(expDate.getTime())) throw new HttpError(400, 'Invalid expense date')

    const created = await prisma.$transaction(
      async (tx) => {
        const map = await ensureDefaultAccounts(tx, body.storeId)
        const expAcc = await tx.account.findUnique({ where: { id: body.accountId } })
        if (!expAcc || expAcc.storeId !== body.storeId) throw new HttpError(400, 'Invalid expense account')

        let creditGlId = map.get('1010')!.id
        if (body.paymentSource === 'Bank') {
          if (body.bankAccountId) {
            const bank = await tx.bankAccount.findUnique({ where: { id: body.bankAccountId } })
            if (!bank || bank.storeId !== body.storeId) throw new HttpError(400, 'Invalid bank account')
            creditGlId = bank.accountId
          } else {
            creditGlId = map.get('1020')!.id
          }
        }

        const amt = dec2(body.amount)
        const count = await tx.expense.count()
        const expenseNumber = `EXP-${1000 + count + 1}`

        let journalEntryId: string | null = null
        if (body.payNow) {
          const j = await postJournalEntry(tx, {
            storeId: body.storeId,
            voucherType: 'auto_expense',
            entryDate: expDate,
            reference: body.reference || expenseNumber,
            description: `Expense ${expenseNumber}: ${body.description}`,
            sourceType: 'expense',
            idempotencyKey: `exp:${expenseNumber}`,
            createdById: req.user!.id,
            lines: [
              { accountId: expAcc.id, debit: amt, credit: 0, memo: body.description },
              { accountId: creditGlId, debit: 0, credit: amt, memo: body.paymentSource },
            ],
          })
          journalEntryId = j.entry.id
        }

        return tx.expense.create({
          data: {
            storeId: body.storeId,
            expenseNumber,
            categoryId: body.categoryId,
            accountId: body.accountId,
            paymentSource: body.paymentSource,
            bankAccountId: body.paymentSource === 'Bank' ? body.bankAccountId || null : null,
            amount: amt,
            expenseDate: expDate,
            reference: body.reference,
            description: body.description,
            attachmentUrl: body.attachmentUrl,
            status: body.payNow ? 'paid' : 'approved',
            approvedById: req.user!.id,
            paidAt: body.payNow ? new Date() : null,
            journalEntryId,
            idempotencyKey: body.requestId,
            createdById: req.user!.id,
          },
        })
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    )

    await writeAudit({
      actorId: req.user!.id,
      storeId: body.storeId,
      action: 'accounting.expense_created',
      detail: `Recorded expense ${created.expenseNumber} (${body.amount.toFixed(2)}, ${created.status})`,
      meta: { expenseId: created.id, journalEntryId: created.journalEntryId },
    }).catch(() => undefined)

    res.status(201).json({ item: created, repeated: false })
  } catch (error) {
    next(zodError(error))
  }
})

accountingRouter.patch('/expenses/:id/status', async (req, res, next) => {
  try {
    const body = z.object({ status: z.enum(['approved', 'paid', 'rejected']) }).parse(req.body)
    const existing = await prisma.expense.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Expense not found')

    const access = await assertStoreAccess(req.user!, existing.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    if (existing.status === 'paid' && body.status !== 'paid') {
      throw new HttpError(409, 'Paid expenses cannot be modified; reverse the journal entry instead')
    }

    const updated = await prisma.$transaction(
      async (tx) => {
        let journalEntryId = existing.journalEntryId
        if (body.status === 'paid' && !journalEntryId) {
          const map = await ensureDefaultAccounts(tx, existing.storeId)
          let creditGlId = map.get('1010')!.id
          if (existing.paymentSource === 'Bank') {
            if (existing.bankAccountId) {
              const bank = await tx.bankAccount.findUnique({ where: { id: existing.bankAccountId } })
              if (bank) creditGlId = bank.accountId
            } else {
              creditGlId = map.get('1020')!.id
            }
          }
          const j = await postJournalEntry(tx, {
            storeId: existing.storeId,
            voucherType: 'auto_expense',
            entryDate: existing.expenseDate,
            reference: existing.reference || existing.expenseNumber,
            description: `Expense ${existing.expenseNumber}: ${existing.description}`,
            sourceType: 'expense',
            sourceId: existing.id,
            idempotencyKey: `exp:${existing.expenseNumber}`,
            createdById: req.user!.id,
            lines: [
              { accountId: existing.accountId, debit: existing.amount, credit: 0, memo: existing.description },
              { accountId: creditGlId, debit: 0, credit: existing.amount, memo: existing.paymentSource },
            ],
          })
          journalEntryId = j.entry.id
        }
        return tx.expense.update({
          where: { id: existing.id },
          data: {
            status: body.status,
            approvedById: body.status === 'approved' || body.status === 'paid' ? req.user!.id : existing.approvedById,
            paidAt: body.status === 'paid' ? new Date() : existing.paidAt,
            journalEntryId,
          },
        })
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    )

    res.json({ item: updated })
  } catch (error) {
    next(zodError(error))
  }
})

/* ========================= H. JOURNAL & VOUCHERS ========================= */

accountingRouter.get('/journals', async (req, res, next) => {
  try {
    const storeId = await resolveStoreId(req.user!, String(req.query.storeId ?? ''))
    const voucherType = String(req.query.voucherType ?? '').trim()
    const status = String(req.query.status ?? '').trim()
    const q = String(req.query.q ?? '').trim()
    const page = Math.max(1, Number(req.query.page ?? 1) || 1)
    const limit = Math.min(100, Math.max(1, Number(req.query.limit ?? 25) || 25))
    const { from, to } = parseRange(
      req.query.from ? String(req.query.from) : undefined,
      req.query.to ? String(req.query.to) : undefined,
    )

    const where: Prisma.JournalEntryWhereInput = {
      storeId,
      ...(voucherType && voucherType !== 'all' ? { voucherType: voucherType as never } : {}),
      ...(status && status !== 'all' ? { status: status as 'posted' | 'reversed' } : {}),
      ...(from || to ? { entryDate: { gte: from, lte: to } } : {}),
      ...(q
        ? {
            OR: [
              { entryNumber: { contains: q, mode: 'insensitive' } },
              { reference: { contains: q, mode: 'insensitive' } },
              { description: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    }

    const [total, entries] = await Promise.all([
      prisma.journalEntry.count({ where }),
      prisma.journalEntry.findMany({
        where,
        include: { lines: { include: { account: { select: { code: true, name: true, type: true } } } } },
        orderBy: [{ entryDate: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ])

    res.json({
      items: entries.map((j) => ({
        id: j.id,
        entryNumber: j.entryNumber,
        voucherType: j.voucherType,
        status: j.status,
        entryDate: j.entryDate.toISOString(),
        reference: j.reference,
        description: j.description,
        reversedEntryId: j.reversedEntryId,
        totalDebit: Math.round(j.lines.reduce((s, l) => s + money(l.debit), 0) * 100) / 100,
        totalCredit: Math.round(j.lines.reduce((s, l) => s + money(l.credit), 0) * 100) / 100,
        lines: j.lines.map((l) => ({
          id: l.id,
          accountId: l.accountId,
          accountCode: l.account.code,
          accountName: l.account.name,
          debit: money(l.debit),
          credit: money(l.credit),
          memo: l.memo,
        })),
      })),
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    })
  } catch (error) {
    next(error)
  }
})


accountingRouter.post('/journals', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        voucherType: z.enum(['journal', 'payment', 'receipt', 'contra']).default('journal'),
        entryDate: z.string().optional(),
        reference: z.string().trim().max(80).default(''),
        description: z.string().trim().min(3).max(240),
        requestId: z.string().trim().min(6).max(80).optional(),
        lines: z
          .array(
            z.object({
              accountId: z.string().min(1),
              debit: z.coerce.number().min(0),
              credit: z.coerce.number().min(0),
              memo: z.string().trim().max(200).optional(),
            }),
          )
          .min(2),
      })
      .parse(req.body)

    const access = await assertStoreAccess(req.user!, body.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    const entryDate = body.entryDate ? new Date(body.entryDate) : new Date()
    if (Number.isNaN(entryDate.getTime())) throw new HttpError(400, 'Invalid entry date')

    const result = await prisma.$transaction(
      (tx) =>
        postJournalEntry(tx, {
          storeId: body.storeId,
          voucherType: body.voucherType,
          entryDate,
          reference: body.reference,
          description: body.description,
          sourceType: 'manual_voucher',
          idempotencyKey: body.requestId ? `manual:${body.requestId}` : undefined,
          createdById: req.user!.id,
          lines: body.lines,
        }),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    )

    if (!result.repeated) {
      await writeAudit({
        actorId: req.user!.id,
        storeId: body.storeId,
        action: 'accounting.journal_posted',
        detail: `Posted ${body.voucherType} voucher ${result.entry.entryNumber}: ${body.description}`,
        meta: { entryId: result.entry.id },
      }).catch(() => undefined)
    }

    res.status(result.repeated ? 200 : 201).json(result)
  } catch (error) {
    next(zodError(error))
  }
})

accountingRouter.post('/journals/:id/reverse', async (req, res, next) => {
  try {
    const body = z.object({ reason: z.string().trim().min(3).max(240) }).parse(req.body)
    const target = await prisma.journalEntry.findUnique({ where: { id: req.params.id } })
    if (!target) throw new HttpError(404, 'Journal entry not found')

    const access = await assertStoreAccess(req.user!, target.storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    assertFinanceWrite(req.user!, access.deskRole)

    const reversal = await prisma.$transaction(
      (tx) =>
        reverseJournalEntry(tx, {
          storeId: target.storeId,
          entryId: target.id,
          userId: req.user!.id,
          reason: body.reason,
        }),
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    )

    await writeAudit({
      actorId: req.user!.id,
      storeId: target.storeId,
      action: 'accounting.journal_reversed',
      detail: `Reversed ${target.entryNumber} -> ${reversal.entryNumber}: ${body.reason}`,
      meta: { originalEntryId: target.id, reversalEntryId: reversal.id },
    }).catch(() => undefined)

    res.status(201).json({ item: reversal })
  } catch (error) {
    next(zodError(error))
  }
})

/* ======================= I. FINANCIAL STATEMENTS ======================= */

accountingRouter.get('/statements', async (req, res, next) => {
  try {
    const storeId = await resolveStoreId(req.user!, String(req.query.storeId ?? ''))
    const { from, to } = parseRange(
      req.query.from ? String(req.query.from) : undefined,
      req.query.to ? String(req.query.to) : undefined,
    )

    await prisma.$transaction((tx) => ensureDefaultAccounts(tx, storeId))

    const [accounts, lines] = await Promise.all([
      prisma.account.findMany({ where: { storeId }, orderBy: { code: 'asc' } }),
      prisma.journalLine.findMany({
        where: {
          entry: {
            storeId,
            ...(from || to ? { entryDate: { gte: from, lte: to } } : {}),
          },
        },
      }),
    ])

    const sumByAcc = new Map<string, { debit: number; credit: number }>()
    for (const l of lines) {
      const cur = sumByAcc.get(l.accountId) ?? { debit: 0, credit: 0 }
      cur.debit += money(l.debit)
      cur.credit += money(l.credit)
      sumByAcc.set(l.accountId, cur)
    }

    const trialBalance = accounts.map((a) => {
      const agg = sumByAcc.get(a.id) ?? { debit: 0, credit: 0 }
      const net = netAccountBalance(a.type, agg.debit, agg.credit)
      const isDebitNormal = a.type === 'asset' || a.type === 'expense'
      const debitBal = isDebitNormal ? (net >= 0 ? net : 0) : net < 0 ? Math.abs(net) : 0
      const creditBal = !isDebitNormal ? (net >= 0 ? net : 0) : net < 0 ? Math.abs(net) : 0
      return {
        id: a.id,
        code: a.code,
        name: a.name,
        type: a.type,
        totalDebit: Math.round(agg.debit * 100) / 100,
        totalCredit: Math.round(agg.credit * 100) / 100,
        debitBalance: Math.round(debitBal * 100) / 100,
        creditBalance: Math.round(creditBal * 100) / 100,
        netBalance: net,
      }
    })

    const tbDebitTotal = Math.round(trialBalance.reduce((s, r) => s + r.debitBalance, 0) * 100) / 100
    const tbCreditTotal = Math.round(trialBalance.reduce((s, r) => s + r.creditBalance, 0) * 100) / 100

    const revenues = trialBalance.filter((r) => r.type === 'revenue')
    const expenses = trialBalance.filter((r) => r.type === 'expense')
    const cogsRow = expenses.find((r) => r.code === '5010')
    const opExpenses = expenses.filter((r) => r.code !== '5010')
    const totalRevenue = Math.round(revenues.reduce((s, r) => s + r.netBalance, 0) * 100) / 100
    const totalCogs = Math.round((cogsRow?.netBalance ?? 0) * 100) / 100
    const grossProfit = Math.round((totalRevenue - totalCogs) * 100) / 100
    const grossMarginPct = totalRevenue > 0 ? Math.round((grossProfit / totalRevenue) * 1000) / 10 : 0
    const totalOperatingExpenses = Math.round(opExpenses.reduce((s, r) => s + r.netBalance, 0) * 100) / 100
    const totalExpenses = Math.round((totalCogs + totalOperatingExpenses) * 100) / 100
    const netProfit = Math.round((grossProfit - totalOperatingExpenses) * 100) / 100

    const assets = trialBalance.filter((r) => r.type === 'asset')
    const liabilities = trialBalance.filter((r) => r.type === 'liability')
    const equity = trialBalance.filter((r) => r.type === 'equity')
    const totalAssets = Math.round(assets.reduce((s, r) => s + r.netBalance, 0) * 100) / 100
    const totalLiabilities = Math.round(liabilities.reduce((s, r) => s + r.netBalance, 0) * 100) / 100
    const totalEquityOnly = Math.round(equity.reduce((s, r) => s + r.netBalance, 0) * 100) / 100
    const totalLiabilitiesAndEquity = Math.round((totalLiabilities + totalEquityOnly + netProfit) * 100) / 100

    res.json({
      trialBalance: {
        rows: trialBalance,
        totalDebitBalance: tbDebitTotal,
        totalCreditBalance: tbCreditTotal,
        balanced: Math.abs(tbDebitTotal - tbCreditTotal) < 0.01,
      },
      profitLoss: {
        revenues,
        cogs: totalCogs,
        grossProfit,
        grossMarginPct,
        operatingExpenses: opExpenses,
        expenses,
        totalRevenue,
        totalOperatingExpenses,
        totalExpenses,
        netProfit,
      },
      balanceSheet: {
        assets,
        liabilities,
        equity,
        retainedEarnings: netProfit,
        totalAssets,
        totalLiabilities,
        totalEquity: Math.round((totalEquityOnly + netProfit) * 100) / 100,
        totalLiabilitiesAndEquity,
        balanced: Math.abs(totalAssets - totalLiabilitiesAndEquity) < 0.01,
      },
    })
  } catch (error) {
    next(error)
  }
})

accountingRouter.get('/valuation', async (req, res, next) => {
  try {
    const storeId = await resolveStoreId(req.user!, req.query.storeId ? String(req.query.storeId) : undefined)
    await assertStoreAccess(req.user!, storeId, { roles: [...ALLOWED_FINANCE_ROLES] })
    await prisma.$transaction((tx) => ensureDefaultAccounts(tx, storeId))

    const invAcc = await prisma.account.findUnique({
      where: { storeId_code: { storeId, code: '1210' } },
      select: { id: true },
    })

    let glInventoryBalance = 0
    if (invAcc) {
      const agg = await prisma.journalLine.aggregate({
        where: {
          accountId: invAcc.id,
          entry: { storeId, status: 'posted' },
        },
        _sum: { debit: true, credit: true },
      })
      glInventoryBalance = Math.round((Number(agg._sum?.debit ?? 0) - Number(agg._sum?.credit ?? 0)) * 100) / 100
    }

    const [products, batches] = await Promise.all([
      prisma.product.findMany({
        where: { storeId },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, sku: true, stock: true, costPrice: true, price: true },
      }),
      prisma.inventoryBatch.findMany({
        where: { storeId, quantity: { gt: 0 } },
        orderBy: [{ expiry: 'asc' }, { createdAt: 'asc' }],
      }),
    ])

    const productMap = new Map(products.map((p) => [p.id, p]))
    const batchedQtyByProduct = new Map<string, number>()
    const batchedCostByProduct = new Map<string, number>()

    const batchRows = batches.map((b) => {
      const prod = productMap.get(b.productId)
      const unitCost = b.unitCost != null ? Number(b.unitCost) : Number(prod?.costPrice ?? 0)
      const totalCost = Math.round(b.quantity * unitCost * 100) / 100
      const retailPrice = Number(prod?.price ?? 0)
      const retailValue = Math.round(b.quantity * retailPrice * 100) / 100

      batchedQtyByProduct.set(b.productId, (batchedQtyByProduct.get(b.productId) ?? 0) + b.quantity)
      batchedCostByProduct.set(b.productId, (batchedCostByProduct.get(b.productId) ?? 0) + totalCost)

      return {
        id: b.id,
        productName: prod?.name ?? 'Unknown Product',
        sku: prod?.sku ?? '',
        batchNumber: b.batchNumber,
        expiry: b.expiry || '',
        quantity: b.quantity,
        unitCost: Math.round(unitCost * 100) / 100,
        totalCost,
        retailValue,
      }
    })

    const totalBatchCostValue = Math.round(batchRows.reduce((s, r) => s + r.totalCost, 0) * 100) / 100

    let totalInventoryCostValue = 0
    let totalRetailValue = 0

    const productRows = products
      .filter((p) => p.stock > 0 || (batchedQtyByProduct.get(p.id) ?? 0) > 0)
      .map((p) => {
        const batchedQty = batchedQtyByProduct.get(p.id) ?? 0
        const batchedCost = batchedCostByProduct.get(p.id) ?? 0
        const unbatchedQty = Math.max(0, p.stock - batchedQty)
        const fallbackCost = Number(p.costPrice ?? 0)
        const totalCostValue = Math.round((batchedCost + unbatchedQty * fallbackCost) * 100) / 100
        const effectiveCostPrice = p.stock > 0 ? Math.round((totalCostValue / p.stock) * 100) / 100 : Math.round(fallbackCost * 100) / 100
        const price = Number(p.price ?? 0)
        const retailValue = Math.round(p.stock * price * 100) / 100
        const marginPct = retailValue > 0 ? Math.round(((retailValue - totalCostValue) / retailValue) * 1000) / 10 : 0

        totalInventoryCostValue += totalCostValue
        totalRetailValue += retailValue

        return {
          id: p.id,
          name: p.name,
          sku: p.sku,
          stock: p.stock,
          costPrice: effectiveCostPrice,
          price: Math.round(price * 100) / 100,
          totalCostValue,
          retailValue,
          marginPct,
        }
      })

    totalInventoryCostValue = Math.round(totalInventoryCostValue * 100) / 100
    totalRetailValue = Math.round(totalRetailValue * 100) / 100
    const potentialGrossMargin = Math.round((totalRetailValue - totalInventoryCostValue) * 100) / 100

    res.json({
      glInventoryBalance,
      totalBatchCostValue,
      totalInventoryCostValue,
      totalRetailValue,
      potentialGrossMargin,
      batches: batchRows,
      products: productRows,
    })
  } catch (error) {
    next(error)
  }
})


