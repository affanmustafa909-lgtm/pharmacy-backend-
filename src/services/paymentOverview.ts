import type { Prisma } from '@prisma/client'
import { prisma } from '../lib/prisma.js'
import { listPaymentTransactions } from './payments.js'

export type PaymentKindFilter = 'all' | 'cod' | 'card'

export type CodPaymentRow = {
  id: string
  orderNumber: string
  customer: { id: string; name: string; email: string }
  storeName: string
  amount: number
  /** collected = rider recorded the cash, due = still to be collected, cancelled = order was cancelled. */
  status: 'collected' | 'due' | 'cancelled'
  collectedAmount: number | null
  collectedAt: string | null
  createdAt: string
}

const round = (value: number) => Math.round(value * 100) / 100

/**
 * One view of every payment that works in the app: card transactions (test mode)
 * and Cash on Delivery orders (collected by the rider at the door).
 */
export async function listAllPayments(input: {
  storeIds: string[] | null
  kind: PaymentKindFilter
  status?: 'pending' | 'processing' | 'succeeded' | 'failed'
  q?: string
  from?: Date
  to?: Date
}) {
  const wantCards = input.kind !== 'cod'
  const wantCod = input.kind !== 'card'
  const cardStatusBlocksCod = Boolean(input.status)

  const cards = wantCards
    ? await listPaymentTransactions({
        storeIds: input.storeIds,
        status: input.status,
        q: input.q,
        from: input.from,
        to: input.to,
      })
    : null

  let cod: CodPaymentRow[] = []
  if (wantCod && !cardStatusBlocksCod) {
    const q = input.q?.trim()
    const where: Prisma.OrderWhereInput = {
      codExpectedAmount: { not: null },
      ...(input.storeIds ? { storeId: { in: input.storeIds } } : {}),
      ...(input.from || input.to ? { createdAt: { gte: input.from, lte: input.to } } : {}),
      ...(q
        ? {
            OR: [
              { number: { contains: q, mode: 'insensitive' } },
              { customer: { name: { contains: q, mode: 'insensitive' } } },
              { customer: { email: { contains: q, mode: 'insensitive' } } },
              { store: { name: { contains: q, mode: 'insensitive' } } },
            ],
          }
        : {}),
    }
    const orders = await prisma.order.findMany({
      where,
      include: {
        customer: { select: { id: true, name: true, email: true } },
        store: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 300,
    })
    cod = orders.map((order) => {
      const collected = order.codCollectedAt != null || order.paymentStatus === 'paid'
      return {
        id: `cod-${order.id}`,
        orderNumber: order.number,
        customer: order.customer,
        storeName: order.store.name,
        amount: round(Number(order.total)),
        status: order.status === 'cancelled' && !collected ? 'cancelled' : collected ? 'collected' : 'due',
        collectedAmount: order.codCollectedAmount == null ? null : round(Number(order.codCollectedAmount)),
        collectedAt: order.codCollectedAt ? order.codCollectedAt.toISOString() : null,
        createdAt: order.createdAt.toISOString(),
      }
    })
  }

  const collected = cod.filter((row) => row.status === 'collected')
  const due = cod.filter((row) => row.status === 'due')
  const sum = (rows: { amount: number }[]) => round(rows.reduce((total, row) => total + row.amount, 0))
  const cardSummary = cards?.summary ?? { totalAttempts: 0, succeeded: 0, failed: 0, succeededAmount: 0, failedAmount: 0 }

  return {
    testMode: true as const,
    summary: {
      ...cardSummary,
      cod: {
        orders: cod.length,
        collected: collected.length,
        collectedAmount: sum(collected),
        due: due.length,
        dueAmount: sum(due),
      },
      /** Money actually received: successful cards plus cash already collected. */
      receivedAmount: round(cardSummary.succeededAmount + sum(collected)),
    },
    transactions: cards?.transactions ?? [],
    codPayments: cod,
  }
}
