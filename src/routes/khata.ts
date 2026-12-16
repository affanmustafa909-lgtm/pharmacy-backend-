import { Prisma } from '@prisma/client'
import { Router } from 'express'
import { z } from 'zod'
import type { AuthUser } from '../lib/auth.js'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { money } from '../services/money.js'
import { postKhataPaymentJournal } from '../services/accounting.js'
import { accessibleStoreIds, assertStoreAccess, canManageOrders, writeAudit } from '../services/permissions.js'

export const khataRouter = Router()
khataRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

const ALLOWED_ROLES = ['OWNER', 'STORE_MANAGER', 'PHARMACIST', 'ORDER_STAFF'] as const

function decStr(value: string | number | Prisma.Decimal): Prisma.Decimal {
  return new Prisma.Decimal(value).toDecimalPlaces(2)
}

function normalizePhone(raw: string): string {
  const cleaned = raw.replace(/[\s\-()]/g, '').trim()
  if (!/^\+?\d{7,18}$/.test(cleaned)) {
    throw new HttpError(400, 'Enter a valid phone number (7 to 18 digits)')
  }
  return cleaned
}

function zodError(err: unknown) {
  return err instanceof z.ZodError ? new HttpError(400, err.issues[0]?.message || 'Invalid request') : err
}

async function resolveStoreScope(user: AuthUser, storeId?: string): Promise<string[] | null> {
  if (storeId) {
    await assertStoreAccess(user, storeId)
    return [storeId]
  }
  const allowed = await accessibleStoreIds(user)
  if (allowed !== null && allowed.length === 0) {
    throw new HttpError(403, 'No pharmacy branch is assigned to this account')
  }
  return allowed ?? null
}

function assertKhataWritePermission(user: AuthUser, deskRole?: string) {
  if (user.role === 'ADMIN') return
  if (canManageOrders(deskRole as never) || deskRole === 'PHARMACIST') return
  throw new HttpError(403, 'You do not have permission to manage Khata accounts')
}

function serializeAccount(
  a: {
    id: string
    storeId: string
    customerId: string | null
    customerType: string
    customerName: string
    phone: string
    address: string
    notes: string
    creditLimit: Prisma.Decimal
    currentBalance: Prisma.Decimal
    status: string
    dueDays: number | null
    lastTransactionAt: Date | null
    createdAt: Date
    updatedAt: Date
    store?: { name: string }
    customer?: { email: string; name: string } | null
  },
  overdueAmount = 0,
) {
  const limitDec = a.creditLimit
  const balDec = a.currentBalance
  const availDec = Prisma.Decimal.max(new Prisma.Decimal(0), limitDec.minus(balDec))
  const utilizationPct = limitDec.gt(0) ? Number(balDec.div(limitDec).times(100).toFixed(1)) : 0
  return {
    id: a.id,
    storeId: a.storeId,
    storeName: a.store?.name ?? '',
    customerId: a.customerId,
    customerEmail: a.customer?.email ?? '',
    customerType: a.customerType,
    customerName: a.customerName,
    phone: a.phone,
    address: a.address,
    notes: a.notes,
    creditLimit: money(limitDec),
    currentBalance: money(balDec),
    availableCredit: money(availDec),
    utilizationPct,
    status: a.status,
    dueDays: a.dueDays,
    overdueAmount,
    isOverdue: overdueAmount > 0,
    lastTransactionAt: a.lastTransactionAt?.toISOString() ?? null,
    createdAt: a.createdAt.toISOString(),
    updatedAt: a.updatedAt.toISOString(),
  }
}

function serializeEntry(e: {
  id: string
  accountId: string
  storeId: string
  entryType: string
  debit: Prisma.Decimal
  credit: Prisma.Decimal
  balanceAfter: Prisma.Decimal
  paymentMethod: string
  receiptNumber: string | null
  reference: string
  notes: string
  orderId: string | null
  orderNumber: string
  salesReturnId: string | null
  cashShiftId: string | null
  dueDate: Date | null
  occurredAt: Date
  createdAt: Date
}) {
  return {
    id: e.id,
    accountId: e.accountId,
    storeId: e.storeId,
    entryType: e.entryType,
    debit: money(e.debit),
    credit: money(e.credit),
    balanceAfter: money(e.balanceAfter),
    paymentMethod: e.paymentMethod,
    receiptNumber: e.receiptNumber,
    reference: e.reference,
    notes: e.notes,
    orderId: e.orderId,
    orderNumber: e.orderNumber,
    salesReturnId: e.salesReturnId,
    cashShiftId: e.cashShiftId,
    dueDate: e.dueDate?.toISOString() ?? null,
    occurredAt: e.occurredAt.toISOString(),
    createdAt: e.createdAt.toISOString(),
  }
}

async function computeOverdueMap(storeIds: string[] | null) {
  const now = new Date()
  const overdueEntries = await prisma.creditLedgerEntry.findMany({
    where: {
      ...(storeIds ? { storeId: { in: storeIds } } : {}),
      entryType: 'credit_sale',
      dueDate: { lt: now },
    },
    select: { accountId: true, debit: true },
  })
  const rawByAccount = new Map<string, Prisma.Decimal>()
  for (const row of overdueEntries) {
    rawByAccount.set(row.accountId, (rawByAccount.get(row.accountId) ?? new Prisma.Decimal(0)).plus(row.debit))
  }
  return rawByAccount
}

/* ======================== SEARCH REGISTERED CUSTOMERS ======================== */

khataRouter.get('/customers', async (req, res, next) => {
  try {
    const q = String(req.query.q ?? '').trim()
    const storeId = String(req.query.storeId ?? '').trim()
    if (storeId) await assertStoreAccess(req.user!, storeId)

    const users = await prisma.user.findMany({
      where: {
        role: 'CUSTOMER',
        email: { not: 'walkin@hera.care' },
        ...(q
          ? {
              OR: [
                { id: { contains: q, mode: 'insensitive' } },
                { name: { contains: q, mode: 'insensitive' } },
                { phone: { contains: q, mode: 'insensitive' } },
                { email: { contains: q, mode: 'insensitive' } },
              ],
            }
          : {}),
      },
      select: {
        id: true,
        name: true,
        phone: true,
        email: true,
        creditAccounts: storeId ? { where: { storeId }, select: { id: true } } : false,
      },
      orderBy: { name: 'asc' },
      take: 30,
    })

    res.json({
      items: users.map((u) => ({
        id: u.id,
        name: u.name,
        phone: u.phone,
        email: u.email,
        alreadyLinked: Array.isArray(u.creditAccounts) && u.creditAccounts.length > 0,
      })),
    })
  } catch (error) {
    next(error)
  }
})

/* ======================== LIST & DASHBOARD SUMMARY ======================== */

khataRouter.get('/accounts', async (req, res, next) => {
  try {
    const query = z
      .object({
        storeId: z.string().optional(),
        q: z.string().optional(),
        status: z.enum(['all', 'active', 'suspended']).default('all'),
        customerType: z.enum(['all', 'registered', 'walk_in']).default('all'),
        overdueOnly: z.enum(['true', 'false']).optional(),
        nearLimit: z.enum(['true', 'false']).optional(),
        sort: z.enum(['balance_desc', 'name_asc', 'recent']).default('balance_desc'),
        page: z.coerce.number().int().min(1).default(1),
        limit: z.coerce.number().int().min(1).max(100).default(25),
      })
      .parse(req.query)

    const storeIds = await resolveStoreScope(req.user!, query.storeId?.trim() || undefined)
    const storeFilter: Prisma.CustomerCreditAccountWhereInput = storeIds ? { storeId: { in: storeIds } } : {}
    const q = query.q?.trim() ?? ''

    const where: Prisma.CustomerCreditAccountWhereInput = {
      ...storeFilter,
      ...(query.status !== 'all' ? { status: query.status } : {}),
      ...(query.customerType !== 'all' ? { customerType: query.customerType } : {}),
      ...(q
        ? {
            OR: [
              { customerName: { contains: q, mode: 'insensitive' } },
              { phone: { contains: q, mode: 'insensitive' } },
              { customerId: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    }

    const orderBy: Prisma.CustomerCreditAccountOrderByWithRelationInput =
      query.sort === 'name_asc'
        ? { customerName: 'asc' }
        : query.sort === 'recent'
          ? { lastTransactionAt: 'desc' }
          : { currentBalance: 'desc' }

    const todayStart = new Date()
    todayStart.setHours(0, 0, 0, 0)

    const [allForKpis, overdueRawMap, todaySalesAgg, todayRecoveriesAgg] = await Promise.all([
      prisma.customerCreditAccount.findMany({
        where: storeFilter,
        select: { id: true, currentBalance: true, creditLimit: true, status: true },
      }),
      computeOverdueMap(storeIds),
      prisma.creditLedgerEntry.aggregate({
        where: {
          ...(storeIds ? { storeId: { in: storeIds } } : {}),
          entryType: 'credit_sale',
          occurredAt: { gte: todayStart },
        },
        _sum: { debit: true },
      }),
      prisma.creditLedgerEntry.aggregate({
        where: {
          ...(storeIds ? { storeId: { in: storeIds } } : {}),
          entryType: 'payment',
          occurredAt: { gte: todayStart },
        },
        _sum: { credit: true },
      }),
    ])

    let totalOutstanding = new Prisma.Decimal(0)
    let accountsWithBalance = 0
    let overdueAccounts = 0
    let nearLimitCount = 0

    for (const acc of allForKpis) {
      totalOutstanding = totalOutstanding.plus(acc.currentBalance)
      if (acc.currentBalance.gt(0)) {
        accountsWithBalance += 1
        if ((overdueRawMap.get(acc.id)?.gt(0) ?? false)) {
          overdueAccounts += 1
        }
      }
      if (acc.creditLimit.gt(0) && acc.currentBalance.gte(acc.creditLimit.times(0.8))) {
        nearLimitCount += 1
      }
    }

    const matchedAccounts = await prisma.customerCreditAccount.findMany({
      where,
      include: { store: { select: { name: true } }, customer: { select: { email: true, name: true } } },
      orderBy,
    })

    const mapped = matchedAccounts
      .map((acc) => {
        const overdueDec =
          acc.currentBalance.gt(0) && overdueRawMap.has(acc.id)
            ? Prisma.Decimal.min(acc.currentBalance, overdueRawMap.get(acc.id)!)
            : new Prisma.Decimal(0)
        return serializeAccount(acc, money(overdueDec))
      })
      .filter((acc) => (query.overdueOnly === 'true' ? acc.isOverdue : true))
      .filter((acc) => (query.nearLimit === 'true' ? acc.creditLimit > 0 && acc.currentBalance >= acc.creditLimit * 0.8 : true))

    const total = mapped.length
    const start = (query.page - 1) * query.limit
    const paged = mapped.slice(start, start + query.limit)

    res.json({
      summary: {
        totalOutstanding: money(totalOutstanding),
        accountsWithBalance,
        overdueAccounts,
        nearLimitCount,
        todayCreditSales: money(todaySalesAgg._sum?.debit ?? 0),
        todayRecoveries: money(todayRecoveriesAgg._sum?.credit ?? 0),
      },
      items: paged,
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.max(1, Math.ceil(total / query.limit)),
      },
    })
  } catch (error) {
    next(zodError(error))
  }
})

/* ============================ CREATE ACCOUNT ============================ */

khataRouter.post('/accounts', async (req, res, next) => {
  try {
    const body = z
      .object({
        storeId: z.string().min(1),
        customerType: z.enum(['registered', 'walk_in']),
        customerId: z.string().optional(),
        customerName: z.string().trim().min(2).max(120).optional(),
        phone: z.string().trim().min(5).max(30).optional(),
        address: z.string().trim().max(240).default(''),
        notes: z.string().trim().max(400).default(''),
        creditLimit: z.coerce.number().min(0).max(10_000_000),
        dueDays: z.union([z.coerce.number().int().min(1).max(365), z.null()]).optional(),
      })
      .parse(req.body)

    const access = await assertStoreAccess(req.user!, body.storeId, { roles: [...ALLOWED_ROLES] })
    assertKhataWritePermission(req.user!, access.deskRole)

    let customerId: string | null = null
    let customerName = body.customerName?.trim() ?? ''
    let phone = ''

    if (body.customerType === 'registered') {
      if (!body.customerId) throw new HttpError(400, 'Select a registered customer')
      const user = await prisma.user.findUnique({ where: { id: body.customerId } })
      if (!user || user.role !== 'CUSTOMER') throw new HttpError(404, 'Registered customer not found')
      customerId = user.id
      customerName = customerName || user.name
      const rawPhone = body.phone?.trim() || user.phone?.trim()
      if (!rawPhone) throw new HttpError(400, 'Phone number is required for Khata account')
      phone = normalizePhone(rawPhone)
    } else {
      if (!customerName || customerName.length < 2) {
        throw new HttpError(400, 'Customer name is required (at least 2 characters)')
      }
      if (!body.phone) throw new HttpError(400, 'Phone number is required')
      phone = normalizePhone(body.phone)
    }

    const dupWhere: Prisma.CustomerCreditAccountWhereInput = {
      storeId: body.storeId,
      OR: [...(customerId ? [{ customerId }] : []), { phone }],
    }
    const existing = await prisma.customerCreditAccount.findFirst({ where: dupWhere })
    if (existing) {
      throw new HttpError(409, 'A Khata account with this customer or phone already exists in this branch')
    }

    const created = await prisma.customerCreditAccount.create({
      data: {
        storeId: body.storeId,
        customerId,
        customerType: body.customerType,
        customerName,
        phone,
        address: body.address,
        notes: body.notes,
        creditLimit: decStr(body.creditLimit),
        currentBalance: decStr(0),
        status: 'active',
        dueDays: body.dueDays ?? null,
        createdById: req.user!.id,
      },
      include: { store: { select: { name: true } }, customer: { select: { email: true, name: true } } },
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: body.storeId,
      action: 'khata.account_created',
      detail: `Created ${body.customerType} Khata account for ${customerName} (${phone}) with limit ${body.creditLimit.toFixed(2)}`,
      meta: { accountId: created.id, customerType: body.customerType, creditLimit: body.creditLimit },
    }).catch(() => undefined)

    res.status(201).json({ item: serializeAccount(created) })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      next(new HttpError(409, 'A Khata account with this customer or phone already exists in this branch'))
      return
    }
    next(zodError(error))
  }
})

/* ============================ ACCOUNT DETAILS ============================ */

khataRouter.get('/accounts/:id', async (req, res, next) => {
  try {
    const account = await prisma.customerCreditAccount.findUnique({
      where: { id: req.params.id },
      include: {
        store: { select: { name: true } },
        customer: { select: { email: true, name: true } },
        entries: { orderBy: [{ occurredAt: 'desc' }, { createdAt: 'desc' }], take: 300 },
      },
    })
    if (!account) throw new HttpError(404, 'Khata account not found')
    await assertStoreAccess(req.user!, account.storeId)

    const now = new Date()
    const overdueSum = account.entries
      .filter((e) => e.entryType === 'credit_sale' && e.dueDate && e.dueDate < now)
      .reduce((acc, e) => acc.plus(e.debit), new Prisma.Decimal(0))
    const overdueAmount = account.currentBalance.gt(0)
      ? money(Prisma.Decimal.min(account.currentBalance, overdueSum))
      : 0

    res.json({
      account: serializeAccount(account, overdueAmount),
      entries: account.entries.map(serializeEntry),
    })
  } catch (error) {
    next(error)
  }
})

/* ====================== UPDATE LIMIT / STATUS / DETAILS ====================== */

khataRouter.patch('/accounts/:id', async (req, res, next) => {
  try {
    const body = z
      .object({
        creditLimit: z.coerce.number().min(0).max(10_000_000).optional(),
        status: z.enum(['active', 'suspended']).optional(),
        dueDays: z.union([z.coerce.number().int().min(1).max(365), z.null()]).optional(),
        address: z.string().trim().max(240).optional(),
        notes: z.string().trim().max(400).optional(),
      })
      .parse(req.body)

    const existing = await prisma.customerCreditAccount.findUnique({ where: { id: req.params.id } })
    if (!existing) throw new HttpError(404, 'Khata account not found')

    const access = await assertStoreAccess(req.user!, existing.storeId, { roles: [...ALLOWED_ROLES] })
    assertKhataWritePermission(req.user!, access.deskRole)

    const updated = await prisma.customerCreditAccount.update({
      where: { id: existing.id },
      data: {
        ...(body.creditLimit !== undefined ? { creditLimit: decStr(body.creditLimit) } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.dueDays !== undefined ? { dueDays: body.dueDays } : {}),
        ...(body.address !== undefined ? { address: body.address } : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
      },
      include: { store: { select: { name: true } }, customer: { select: { email: true, name: true } } },
    })

    if (body.creditLimit !== undefined && money(existing.creditLimit) !== body.creditLimit) {
      await writeAudit({
        actorId: req.user!.id,
        storeId: existing.storeId,
        action: 'khata.limit_updated',
        detail: `Updated credit limit for ${existing.customerName} from ${money(existing.creditLimit).toFixed(2)} to ${body.creditLimit.toFixed(2)}`,
        meta: { accountId: existing.id, previousLimit: money(existing.creditLimit), nextLimit: body.creditLimit },
      }).catch(() => undefined)
    }

    if (body.status !== undefined && body.status !== existing.status) {
      await writeAudit({
        actorId: req.user!.id,
        storeId: existing.storeId,
        action: body.status === 'suspended' ? 'khata.account_suspended' : 'khata.account_reactivated',
        detail: `${body.status === 'suspended' ? 'Suspended' : 'Reactivated'} Khata account for ${existing.customerName}`,
        meta: { accountId: existing.id, status: body.status },
      }).catch(() => undefined)
    }

    res.json({ item: serializeAccount(updated) })
  } catch (error) {
    next(zodError(error))
  }
})

/* =========================== RECORD PAYMENT RECOVERY =========================== */

khataRouter.post('/accounts/:id/payments', async (req, res, next) => {
  try {
    const body = z
      .object({
        amount: z.coerce.number().positive('Payment amount must be greater than 0').max(10_000_000),
        paymentMethod: z.enum(['Cash', 'Card', 'Bank', 'JazzCash', 'Easypaisa']).default('Cash'),
        paymentDate: z.string().optional(),
        reference: z.string().trim().max(80).default(''),
        notes: z.string().trim().max(240).default(''),
        requestId: z.string().trim().min(6).max(80).optional(),
      })
      .parse(req.body)

    const target = await prisma.customerCreditAccount.findUnique({ where: { id: req.params.id } })
    if (!target) throw new HttpError(404, 'Khata account not found')

    const access = await assertStoreAccess(req.user!, target.storeId, { roles: [...ALLOWED_ROLES] })
    assertKhataWritePermission(req.user!, access.deskRole)

    if (body.requestId) {
      const existingEntry = await prisma.creditLedgerEntry.findUnique({ where: { requestId: body.requestId } })
      if (existingEntry) {
        const currentAcc = await prisma.customerCreditAccount.findUnique({
          where: { id: target.id },
          include: { store: { select: { name: true } }, customer: { select: { email: true, name: true } } },
        })
        res.json({
          entry: serializeEntry(existingEntry),
          account: currentAcc ? serializeAccount(currentAcc) : null,
          repeated: true,
        })
        return
      }
    }

    const todayStr = new Date().toISOString().slice(0, 10)
    const occurredAt =
      !body.paymentDate || body.paymentDate.slice(0, 10) === todayStr ? new Date() : new Date(body.paymentDate)
    if (Number.isNaN(occurredAt.getTime())) throw new HttpError(400, 'Invalid payment date')
    const amountDec = decStr(body.amount)

    const result = await prisma.$transaction(
      async (tx) => {
        const account = await tx.customerCreditAccount.findUnique({ where: { id: target.id } })
        if (!account) throw new HttpError(404, 'Khata account not found')
        if (amountDec.gt(account.currentBalance)) {
          throw new HttpError(
            400,
            `Payment exceeds outstanding balance (${money(account.currentBalance).toFixed(2)})`,
          )
        }

        const nextBalance = account.currentBalance.minus(amountDec).toDecimalPlaces(2)
        const activeShift =
          body.paymentMethod === 'Cash'
            ? await tx.cashShift.findFirst({ where: { storeId: account.storeId, status: 'open' }, select: { id: true } })
            : null

        const payCount = await tx.creditLedgerEntry.count({ where: { entryType: 'payment' } })
        const receiptNumber = `KHT-PAY-${1000 + payCount + 1}`

        const entry = await tx.creditLedgerEntry.create({
          data: {
            accountId: account.id,
            storeId: account.storeId,
            entryType: 'payment',
            debit: decStr(0),
            credit: amountDec,
            balanceAfter: nextBalance,
            paymentMethod: body.paymentMethod,
            receiptNumber,
            reference: body.reference,
            notes: body.notes,
            cashShiftId: activeShift?.id ?? null,
            requestId: body.requestId,
            createdById: req.user!.id,
            occurredAt,
          },
        })

        const updatedAccount = await tx.customerCreditAccount.update({
          where: { id: account.id },
          data: {
            currentBalance: nextBalance,
            lastTransactionAt: occurredAt,
          },
          include: { store: { select: { name: true } }, customer: { select: { email: true, name: true } } },
        })

        await postKhataPaymentJournal(tx, {
          storeId: account.storeId,
          entryId: entry.id,
          receiptNumber,
          customerName: account.customerName,
          amount: amountDec,
          paymentMethod: body.paymentMethod,
          userId: req.user!.id,
        })

        return { entry, updatedAccount }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    )

    await writeAudit({
      actorId: req.user!.id,
      storeId: target.storeId,
      action: 'khata.payment_recorded',
      detail: `Recovered ${amountDec.toFixed(2)} (${body.paymentMethod}) from ${target.customerName} · Receipt ${result.entry.receiptNumber}`,
      meta: {
        accountId: target.id,
        entryId: result.entry.id,
        receiptNumber: result.entry.receiptNumber,
        amount: money(amountDec),
        paymentMethod: body.paymentMethod,
        cashShiftId: result.entry.cashShiftId,
      },
    }).catch(() => undefined)

    res.status(201).json({
      entry: serializeEntry(result.entry),
      account: serializeAccount(result.updatedAccount),
      repeated: false,
    })
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      next(new HttpError(409, 'Duplicate payment request detected'))
      return
    }
    next(zodError(error))
  }
})

/* =========================== IMMUTABLE ADJUSTMENT =========================== */

khataRouter.post('/accounts/:id/adjustments', async (req, res, next) => {
  try {
    const body = z
      .object({
        direction: z.enum(['debit', 'credit']),
        amount: z.coerce.number().positive().max(10_000_000),
        notes: z.string().trim().min(3, 'Adjustment reason is required').max(240),
        requestId: z.string().trim().min(6).max(80).optional(),
      })
      .parse(req.body)

    const target = await prisma.customerCreditAccount.findUnique({ where: { id: req.params.id } })
    if (!target) throw new HttpError(404, 'Khata account not found')

    const access = await assertStoreAccess(req.user!, target.storeId, { roles: ['OWNER', 'STORE_MANAGER', 'PHARMACIST'] })
    assertKhataWritePermission(req.user!, access.deskRole)

    if (body.requestId) {
      const existingEntry = await prisma.creditLedgerEntry.findUnique({ where: { requestId: body.requestId } })
      if (existingEntry) {
        const acc = await prisma.customerCreditAccount.findUnique({
          where: { id: target.id },
          include: { store: { select: { name: true } }, customer: { select: { email: true, name: true } } },
        })
        res.json({ entry: serializeEntry(existingEntry), account: acc ? serializeAccount(acc) : null, repeated: true })
        return
      }
    }

    const amountDec = decStr(body.amount)
    const result = await prisma.$transaction(
      async (tx) => {
        const account = await tx.customerCreditAccount.findUnique({ where: { id: target.id } })
        if (!account) throw new HttpError(404, 'Khata account not found')
        if (body.direction === 'credit' && amountDec.gt(account.currentBalance)) {
          throw new HttpError(400, 'Credit adjustment cannot exceed current outstanding balance')
        }
        const nextBalance =
          body.direction === 'debit'
            ? account.currentBalance.plus(amountDec).toDecimalPlaces(2)
            : account.currentBalance.minus(amountDec).toDecimalPlaces(2)
        const now = new Date()
        const entry = await tx.creditLedgerEntry.create({
          data: {
            accountId: account.id,
            storeId: account.storeId,
            entryType: 'adjustment',
            debit: body.direction === 'debit' ? amountDec : decStr(0),
            credit: body.direction === 'credit' ? amountDec : decStr(0),
            balanceAfter: nextBalance,
            notes: body.notes,
            requestId: body.requestId,
            createdById: req.user!.id,
            occurredAt: now,
          },
        })
        const updatedAccount = await tx.customerCreditAccount.update({
          where: { id: account.id },
          data: { currentBalance: nextBalance, lastTransactionAt: now },
          include: { store: { select: { name: true } }, customer: { select: { email: true, name: true } } },
        })
        return { entry, updatedAccount }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    )

    await writeAudit({
      actorId: req.user!.id,
      storeId: target.storeId,
      action: 'khata.adjustment',
      detail: `Posted ${body.direction} adjustment of ${amountDec.toFixed(2)} for ${target.customerName}: ${body.notes}`,
      meta: { accountId: target.id, entryId: result.entry.id, direction: body.direction, amount: money(amountDec) },
    }).catch(() => undefined)

    res.status(201).json({ entry: serializeEntry(result.entry), account: serializeAccount(result.updatedAccount), repeated: false })
  } catch (error) {
    next(zodError(error))
  }
})

/* ================================ REPORTS ================================ */

function csvEscape(v: unknown) {
  const s = String(v ?? '')
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

khataRouter.get('/reports', async (req, res, next) => {
  try {
    const query = z
      .object({
        storeId: z.string().optional(),
        type: z.enum(['outstanding', 'branches', 'overdue', 'recoveries', 'credit_sales', 'ledger']).default('outstanding'),
        accountId: z.string().optional(),
        from: z.string().optional(),
        to: z.string().optional(),
        format: z.enum(['json', 'csv']).default('json'),
      })
      .parse(req.query)

    const storeIds = await resolveStoreScope(req.user!, query.storeId?.trim() || undefined)
    const storeFilter = storeIds ? { storeId: { in: storeIds } } : {}

    const from = query.from ? new Date(query.from) : undefined
    const to = query.to ? new Date(query.to) : undefined
    if (from && Number.isNaN(from.getTime())) throw new HttpError(400, 'Invalid start date')
    if (to && Number.isNaN(to.getTime())) throw new HttpError(400, 'Invalid end date')
    if (to) to.setHours(23, 59, 59, 999)
    const occurredAt = from || to ? { gte: from, lte: to } : undefined

    let headers: string[] = []
    let rows: Array<Record<string, string | number | null>> = []

    if (query.type === 'outstanding' || query.type === 'overdue') {
      const accounts = await prisma.customerCreditAccount.findMany({
        where: { ...storeFilter, currentBalance: { gt: 0 } },
        include: { store: { select: { name: true } } },
        orderBy: { currentBalance: 'desc' },
      })
      const overdueMap = await computeOverdueMap(storeIds)
      const list = accounts
        .map((a) => {
          const overdueDec = overdueMap.has(a.id)
            ? Prisma.Decimal.min(a.currentBalance, overdueMap.get(a.id)!)
            : new Prisma.Decimal(0)
          return serializeAccount(a, money(overdueDec))
        })
        .filter((a) => (query.type === 'overdue' ? a.isOverdue : true))

      headers = ['Customer', 'Phone', 'Type', 'Branch', 'Credit Limit', 'Outstanding', 'Overdue', 'Available', 'Status']
      rows = list.map((a) => ({
        Customer: a.customerName,
        Phone: a.phone,
        Type: a.customerType,
        Branch: a.storeName,
        'Credit Limit': a.creditLimit,
        Outstanding: a.currentBalance,
        Overdue: a.overdueAmount,
        Available: a.availableCredit,
        Status: a.status,
      }))
    } else if (query.type === 'branches') {
      const accounts = await prisma.customerCreditAccount.findMany({
        where: storeFilter,
        include: { store: { select: { name: true } } },
      })
      const byStore = new Map<string, { branch: string; accounts: number; activeWithBal: number; totalLimit: Prisma.Decimal; totalOutstanding: Prisma.Decimal }>()
      for (const a of accounts) {
        const cur = byStore.get(a.storeId) ?? {
          branch: a.store.name,
          accounts: 0,
          activeWithBal: 0,
          totalLimit: new Prisma.Decimal(0),
          totalOutstanding: new Prisma.Decimal(0),
        }
        cur.accounts += 1
        if (a.currentBalance.gt(0)) cur.activeWithBal += 1
        cur.totalLimit = cur.totalLimit.plus(a.creditLimit)
        cur.totalOutstanding = cur.totalOutstanding.plus(a.currentBalance)
        byStore.set(a.storeId, cur)
      }
      headers = ['Branch', 'Total Accounts', 'With Balance', 'Total Credit Limit', 'Total Outstanding']
      rows = Array.from(byStore.values()).map((b) => ({
        Branch: b.branch,
        'Total Accounts': b.accounts,
        'With Balance': b.activeWithBal,
        'Total Credit Limit': money(b.totalLimit),
        'Total Outstanding': money(b.totalOutstanding),
      }))
    } else {
      const entryType =
        query.type === 'recoveries' ? 'payment' : query.type === 'credit_sales' ? 'credit_sale' : undefined
      if (query.type === 'ledger' && !query.accountId) {
        throw new HttpError(400, 'Select a customer account for ledger statement')
      }
      const entries = await prisma.creditLedgerEntry.findMany({
        where: {
          ...storeFilter,
          ...(entryType ? { entryType } : {}),
          ...(query.accountId ? { accountId: query.accountId } : {}),
          ...(occurredAt ? { occurredAt } : {}),
        },
        include: {
          account: { select: { customerName: true, phone: true } },
          store: { select: { name: true } },
        },
        orderBy: { occurredAt: 'desc' },
        take: 1000,
      })
      headers = ['Date', 'Branch', 'Customer', 'Phone', 'Type', 'Reference / Receipt', 'Method', 'Debit', 'Credit', 'Balance After', 'Notes']
      rows = entries.map((e) => ({
        Date: e.occurredAt.toISOString(),
        Branch: e.store.name,
        Customer: e.account.customerName,
        Phone: e.account.phone,
        Type: e.entryType,
        'Reference / Receipt': e.receiptNumber || e.orderNumber || e.reference || '—',
        Method: e.paymentMethod || '—',
        Debit: money(e.debit),
        Credit: money(e.credit),
        'Balance After': money(e.balanceAfter),
        Notes: e.notes || '',
      }))
    }

    if (query.format === 'csv') {
      const csvLines = [
        headers.map(csvEscape).join(','),
        ...rows.map((r) => headers.map((h) => csvEscape(r[h])).join(',')),
      ]
      res.setHeader('Content-Type', 'text/csv; charset=utf-8')
      res.setHeader('Content-Disposition', `attachment; filename="khata-${query.type}.csv"`)
      res.send(csvLines.join('\r\n'))
      return
    }

    res.json({ headers, rows })
  } catch (error) {
    next(zodError(error))
  }
})
