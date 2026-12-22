import type { Prisma, SubscriptionFrequency } from '@prisma/client'
import { isCustomerListableStore } from '../domain/pakistanLocation.js'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { sellableStock } from './inventory.js'
import { money } from './money.js'
import { notifyCustomer } from './notifications.js'

const OPEN_REFILL_STATUSES = ['pending_approval', 'approved'] as const

export type SubscriptionItemInput = {
  productId: string
  quantity: number
}

type SnapshotItem = {
  productId: string
  quantity: number
  name: string
  price: number
  storeId: string
  storeName: string
  rxRequired: boolean
  inStock: boolean
}

function addFrequency(date: Date, frequency: SubscriptionFrequency) {
  const next = new Date(date.getTime())
  if (frequency === 'weekly') next.setUTCDate(next.getUTCDate() + 7)
  else next.setUTCMonth(next.getUTCMonth() + 1)
  return next
}

function parseDate(value: string | Date | undefined, fallback?: Date) {
  if (!value) {
    if (fallback) return fallback
    throw new HttpError(400, 'Choose a refill date')
  }
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) throw new HttpError(400, 'Choose a valid refill date')
  return date
}

async function assertAddress(customerId: string, addressId?: string | null) {
  if (!addressId) throw new HttpError(400, 'Choose a delivery address')
  const address = await prisma.customerAddress.findFirst({
    where: { id: addressId, customerId },
  })
  if (!address) throw new HttpError(400, 'Delivery address not found')
  return address
}

async function loadSellableProducts(items: SubscriptionItemInput[]) {
  if (!items.length) throw new HttpError(400, 'Add at least one medicine')
  if (items.length > 20) throw new HttpError(400, 'A subscription can include up to 20 medicines')

  const merged = new Map<string, number>()
  for (const item of items) {
    const quantity = Math.floor(item.quantity)
    if (!item.productId || quantity < 1) throw new HttpError(400, 'Each medicine needs a quantity of at least 1')
    merged.set(item.productId, (merged.get(item.productId) ?? 0) + quantity)
  }

  const products = await prisma.product.findMany({
    where: { id: { in: [...merged.keys()] } },
    include: { store: { select: { id: true, name: true } } },
  })
  if (products.length !== merged.size) throw new HttpError(400, 'One or more medicines are no longer available')

  for (const product of products) {
    if (!product.published || !product.onlineSale || product.held) {
      throw new HttpError(400, `${product.name} is not available for subscription`)
    }
  }

  return products.map((product) => ({
    product,
    quantity: merged.get(product.id) ?? 1,
  }))
}

function snapshotItems(
  rows: Array<{
    product: {
      id: string
      name: string
      price: Prisma.Decimal
      storeId: string
      rxRequired: boolean
      stock: number
      held: boolean
      onlineSale: boolean
      store: { name: string }
    }
    quantity: number
  }>,
): SnapshotItem[] {
  return rows.map((row) => ({
    productId: row.product.id,
    quantity: row.quantity,
    name: row.product.name,
    price: money(row.product.price),
    storeId: row.product.storeId,
    storeName: row.product.store.name,
    rxRequired: row.product.rxRequired,
    inStock: row.product.stock >= row.quantity && !row.product.held && row.product.onlineSale,
  }))
}

function mapSubscription(row: {
  id: string
  name: string
  frequency: SubscriptionFrequency
  status: string
  addressId: string | null
  nextRefillAt: Date
  lastRefillAt: Date | null
  pausedAt: Date | null
  cancelledAt: Date | null
  createdAt: Date
  updatedAt: Date
  address: { id: string; label: string; line: string } | null
  items: Array<{
    id: string
    productId: string
    quantity: number
    product: {
      name: string
      price: Prisma.Decimal
      storeId: string
      rxRequired: boolean
      stock: number
      imageUrl: string
      store: { name: string }
    }
  }>
  refills?: Array<{ id: string; status: string; dueAt: Date; createdAt: Date }>
}) {
  const pendingRefill = row.refills?.find((item) => item.status === 'pending_approval' || item.status === 'approved') ?? null
  return {
    id: row.id,
    name: row.name,
    frequency: row.frequency,
    status: row.status,
    addressId: row.addressId,
    address: row.address
      ? { id: row.address.id, label: row.address.label, line: row.address.line }
      : null,
    nextRefillAt: row.nextRefillAt.toISOString(),
    lastRefillAt: row.lastRefillAt?.toISOString() ?? null,
    pausedAt: row.pausedAt?.toISOString() ?? null,
    cancelledAt: row.cancelledAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    pendingRefill: pendingRefill
      ? {
          id: pendingRefill.id,
          status: pendingRefill.status,
          dueAt: pendingRefill.dueAt.toISOString(),
        }
      : null,
    items: row.items.map((item) => ({
      id: item.id,
      productId: item.productId,
      quantity: item.quantity,
      name: item.product.name,
      price: money(item.product.price),
      storeId: item.product.storeId,
      storeName: item.product.store.name,
      rxRequired: item.product.rxRequired,
      stock: item.product.stock,
      imageUrl: item.product.imageUrl,
    })),
  }
}

function mapRefill(row: {
  id: string
  subscriptionId: string
  status: string
  dueAt: Date
  addressId: string | null
  itemsJson: Prisma.JsonValue
  approvedAt: Date | null
  rejectedAt: Date | null
  orderedAt: Date | null
  orderNumber: string
  checkoutGroupId: string
  createdAt: Date
  subscription?: { name: string; frequency: SubscriptionFrequency }
}) {
  return {
    id: row.id,
    subscriptionId: row.subscriptionId,
    subscriptionName: row.subscription?.name ?? '',
    frequency: row.subscription?.frequency ?? null,
    status: row.status,
    dueAt: row.dueAt.toISOString(),
    addressId: row.addressId,
    items: Array.isArray(row.itemsJson) ? row.itemsJson : [],
    approvedAt: row.approvedAt?.toISOString() ?? null,
    rejectedAt: row.rejectedAt?.toISOString() ?? null,
    orderedAt: row.orderedAt?.toISOString() ?? null,
    orderNumber: row.orderNumber,
    checkoutGroupId: row.checkoutGroupId,
    createdAt: row.createdAt.toISOString(),
    requiresApproval: row.status === 'pending_approval',
    paymentRequired: false,
  }
}

const subscriptionInclude = {
  address: { select: { id: true, label: true, line: true } },
  items: {
    include: {
      product: {
        select: {
          name: true,
          price: true,
          storeId: true,
          rxRequired: true,
          stock: true,
          imageUrl: true,
          store: { select: { name: true } },
        },
      },
    },
  },
  refills: {
    where: { status: { in: [...OPEN_REFILL_STATUSES] } },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
    select: { id: true, status: true, dueAt: true, createdAt: true },
  },
}

async function getOwnedSubscription(customerId: string, id: string) {
  const row = await prisma.medicineSubscription.findFirst({
    where: { id, customerId },
    include: subscriptionInclude,
  })
  if (!row) throw new HttpError(404, 'Subscription not found')
  return row
}

export async function searchSubscriptionMedicines(query?: string) {
  const q = query?.trim() ?? ''
  const products = await prisma.product.findMany({
    where: {
      held: false,
      onlineSale: true,
      published: true,
      ...(q
        ? {
            OR: [
              { name: { contains: q, mode: 'insensitive' } },
              { brand: { contains: q, mode: 'insensitive' } },
              { genericName: { contains: q, mode: 'insensitive' } },
              { strength: { contains: q, mode: 'insensitive' } },
              { sku: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    },
    include: { store: true },
    orderBy: { name: 'asc' },
    take: 40,
  })

  const medicines = []
  for (const product of products) {
    if (!product.store || !isCustomerListableStore(product.store)) continue
    const stock = await sellableStock(product.id)
    if (stock < 1) continue
    medicines.push({
      id: product.id,
      name: product.name,
      brand: product.brand,
      price: money(product.price),
      storeId: product.storeId,
      storeName: product.store.name,
      rxRequired: product.rxRequired,
      stock,
      imageUrl: product.imageUrl,
      unitLabel: product.unitLabel,
    })
    if (medicines.length >= 20) break
  }
  return medicines
}

export async function listSubscriptions(customerId: string) {
  const rows = await prisma.medicineSubscription.findMany({
    where: { customerId },
    include: subscriptionInclude,
    orderBy: { updatedAt: 'desc' },
  })
  return rows.map(mapSubscription)
}

export async function getSubscription(customerId: string, id: string) {
  return mapSubscription(await getOwnedSubscription(customerId, id))
}

export async function createSubscription(input: {
  customerId: string
  name?: string
  frequency: SubscriptionFrequency
  addressId: string
  nextRefillAt?: string
  items: SubscriptionItemInput[]
}) {
  await assertAddress(input.customerId, input.addressId)
  const products = await loadSellableProducts(input.items)
  const nextRefillAt = parseDate(input.nextRefillAt, addFrequency(new Date(), input.frequency))

  const created = await prisma.medicineSubscription.create({
    data: {
      customerId: input.customerId,
      name: input.name?.trim() || 'Medicine subscription',
      frequency: input.frequency,
      addressId: input.addressId,
      nextRefillAt,
      items: {
        create: products.map((row) => ({
          productId: row.product.id,
          quantity: row.quantity,
        })),
      },
    },
  })

  if (nextRefillAt.getTime() <= Date.now()) {
    await generateRefillForSubscription(created.id)
  }

  return getSubscription(input.customerId, created.id)
}

export async function updateSubscription(input: {
  customerId: string
  id: string
  name?: string
  frequency?: SubscriptionFrequency
  addressId?: string
  nextRefillAt?: string
  items?: SubscriptionItemInput[]
}) {
  const current = await getOwnedSubscription(input.customerId, input.id)
  if (current.status === 'cancelled') throw new HttpError(400, 'Cancelled subscriptions cannot be edited')
  if (input.addressId) await assertAddress(input.customerId, input.addressId)

  const products = input.items ? await loadSellableProducts(input.items) : null

  await prisma.$transaction(async (tx) => {
    await tx.medicineSubscription.update({
      where: { id: current.id },
      data: {
        name: input.name?.trim() || undefined,
        frequency: input.frequency,
        addressId: input.addressId,
        nextRefillAt: input.nextRefillAt ? parseDate(input.nextRefillAt) : undefined,
      },
    })
    if (products) {
      await tx.medicineSubscriptionItem.deleteMany({ where: { subscriptionId: current.id } })
      await tx.medicineSubscriptionItem.createMany({
        data: products.map((row) => ({
          subscriptionId: current.id,
          productId: row.product.id,
          quantity: row.quantity,
        })),
      })
    }
  })

  return getSubscription(input.customerId, current.id)
}

export async function pauseSubscription(customerId: string, id: string) {
  const current = await getOwnedSubscription(customerId, id)
  if (current.status !== 'active') throw new HttpError(400, 'Only active subscriptions can be paused')
  await prisma.medicineSubscription.update({
    where: { id },
    data: { status: 'paused', pausedAt: new Date() },
  })
  return getSubscription(customerId, id)
}

export async function resumeSubscription(customerId: string, id: string) {
  const current = await getOwnedSubscription(customerId, id)
  if (current.status !== 'paused') throw new HttpError(400, 'Only paused subscriptions can be resumed')
  const wasDue = current.nextRefillAt.getTime() <= Date.now()
  await prisma.medicineSubscription.update({
    where: { id },
    data: { status: 'active', pausedAt: null },
  })
  if (wasDue) await generateRefillForSubscription(id)
  return getSubscription(customerId, id)
}

export async function cancelSubscription(customerId: string, id: string) {
  const current = await getOwnedSubscription(customerId, id)
  if (current.status === 'cancelled') return mapSubscription(current)
  await prisma.$transaction([
    prisma.medicineSubscription.update({
      where: { id },
      data: { status: 'cancelled', cancelledAt: new Date() },
    }),
    prisma.subscriptionRefillRequest.updateMany({
      where: { subscriptionId: id, status: { in: [...OPEN_REFILL_STATUSES] } },
      data: { status: 'cancelled' },
    }),
  ])
  return getSubscription(customerId, id)
}

export async function listSubscriptionRefills(customerId: string, subscriptionId: string) {
  await getOwnedSubscription(customerId, subscriptionId)
  const rows = await prisma.subscriptionRefillRequest.findMany({
    where: { customerId, subscriptionId },
    include: { subscription: { select: { name: true, frequency: true } } },
    orderBy: { createdAt: 'desc' },
  })
  return rows.map(mapRefill)
}

export async function listPendingRefills(customerId: string) {
  const rows = await prisma.subscriptionRefillRequest.findMany({
    where: { customerId, status: { in: [...OPEN_REFILL_STATUSES] } },
    include: { subscription: { select: { name: true, frequency: true } } },
    orderBy: { createdAt: 'desc' },
  })
  return rows.map(mapRefill)
}

export async function getRefill(customerId: string, id: string) {
  const row = await prisma.subscriptionRefillRequest.findFirst({
    where: { id, customerId },
    include: { subscription: { select: { name: true, frequency: true } } },
  })
  if (!row) throw new HttpError(404, 'Refill request not found')
  return mapRefill(row)
}

async function generateRefillForSubscription(subscriptionId: string) {
  const subscription = await prisma.medicineSubscription.findUnique({
    where: { id: subscriptionId },
    include: {
      items: {
        include: {
          product: { include: { store: { select: { name: true } } } },
        },
      },
    },
  })
  if (!subscription || subscription.status !== 'active') return null

  const open = await prisma.subscriptionRefillRequest.findFirst({
    where: { subscriptionId, status: { in: [...OPEN_REFILL_STATUSES] } },
  })
  if (open) {
    if (subscription.nextRefillAt.getTime() <= Date.now()) {
      await prisma.medicineSubscription.update({
        where: { id: subscription.id },
        data: { nextRefillAt: addFrequency(new Date(), subscription.frequency) },
      })
    }
    return open
  }

  if (!subscription.items.length) return null

  const items = snapshotItems(
    subscription.items.map((item) => ({ product: item.product, quantity: item.quantity })),
  )

  let refill
  try {
    refill = await prisma.$transaction(async (tx) => {
      const created = await tx.subscriptionRefillRequest.create({
        data: {
          subscriptionId: subscription.id,
          customerId: subscription.customerId,
          dueAt: subscription.nextRefillAt,
          addressId: subscription.addressId,
          itemsJson: items,
        },
      })
      await tx.medicineSubscription.update({
        where: { id: subscription.id },
        data: {
          lastRefillAt: new Date(),
          nextRefillAt: addFrequency(
            subscription.nextRefillAt.getTime() < Date.now() ? new Date() : subscription.nextRefillAt,
            subscription.frequency,
          ),
        },
      })
      return created
    })
  } catch (error) {
    const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : ''
    if (code !== 'P2002') throw error
    return prisma.subscriptionRefillRequest.findFirst({
      where: { subscriptionId, status: { in: [...OPEN_REFILL_STATUSES] } },
    })
  }

  await notifyCustomer({
    customerId: subscription.customerId,
    type: 'subscription_refill',
    title: 'Refill approval needed',
    body: 'A medicine refill is ready. Approve it to continue to checkout. No payment is taken automatically.',
    data: {
      kind: 'subscription_refill',
      subscriptionId: subscription.id,
      refillId: refill.id,
    },
  })

  return refill
}

export async function approveRefill(customerId: string, id: string) {
  const refill = await prisma.subscriptionRefillRequest.findFirst({
    where: { id, customerId },
    include: { subscription: true },
  })
  if (!refill) throw new HttpError(404, 'Refill request not found')
  if (refill.subscription.status === 'cancelled') throw new HttpError(400, 'This subscription is cancelled')
  if (refill.status === 'approved') {
    return {
      refill: await getRefill(customerId, id),
      checkout: checkoutPayload(refill),
    }
  }
  if (refill.status !== 'pending_approval') throw new HttpError(400, 'This refill is no longer waiting for approval')

  const updated = await prisma.subscriptionRefillRequest.update({
    where: { id },
    data: { status: 'approved', approvedAt: new Date() },
  })

  await notifyCustomer({
    customerId,
    type: 'subscription_refill_approved',
    title: 'Refill approved',
    body: 'Continue to checkout to place this refill. Payment is only taken if you complete checkout.',
    data: {
      kind: 'subscription_refill',
      subscriptionId: refill.subscriptionId,
      refillId: refill.id,
    },
  })

  return {
    refill: await getRefill(customerId, updated.id),
    checkout: checkoutPayload(updated),
  }
}

function checkoutPayload(refill: { id: string; addressId: string | null; itemsJson: Prisma.JsonValue }) {
  const items = Array.isArray(refill.itemsJson) ? (refill.itemsJson as SnapshotItem[]) : []
  return {
    refillId: refill.id,
    addressId: refill.addressId,
    items: items.map((item) => ({
      productId: item.productId,
      quantity: item.quantity,
    })),
    autoPay: false,
  }
}

export async function rejectRefill(customerId: string, id: string) {
  const refill = await prisma.subscriptionRefillRequest.findFirst({
    where: { id, customerId },
  })
  if (!refill) throw new HttpError(404, 'Refill request not found')
  if (refill.status !== 'pending_approval' && refill.status !== 'approved') {
    throw new HttpError(400, 'This refill can no longer be rejected')
  }
  await prisma.subscriptionRefillRequest.update({
    where: { id },
    data: { status: 'rejected', rejectedAt: new Date() },
  })
  await notifyCustomer({
    customerId,
    type: 'subscription_refill_rejected',
    title: 'Refill skipped',
    body: 'This refill was rejected. The subscription stays active for the next scheduled date.',
    data: {
      kind: 'subscription_refill',
      subscriptionId: refill.subscriptionId,
      refillId: refill.id,
    },
  })
  return getRefill(customerId, id)
}

export async function completeRefill(input: {
  customerId: string
  id: string
  orderNumber?: string
  checkoutGroupId?: string
}) {
  const refill = await prisma.subscriptionRefillRequest.findFirst({
    where: { id: input.id, customerId: input.customerId },
  })
  if (!refill) throw new HttpError(404, 'Refill request not found')
  if (refill.status === 'ordered') return getRefill(input.customerId, input.id)
  if (refill.status !== 'approved') throw new HttpError(400, 'Approve this refill before checkout')
  if (!input.orderNumber) throw new HttpError(400, 'Place the refill order before completing it')

  const order = await prisma.order.findFirst({
    where: { number: input.orderNumber, customerId: input.customerId },
    select: { number: true, checkoutGroupId: true },
  })
  if (!order) throw new HttpError(400, 'Order not found for this refill')

  const relatedOrders = await prisma.order.findMany({
    where: order.checkoutGroupId
      ? { customerId: input.customerId, checkoutGroupId: order.checkoutGroupId }
      : { customerId: input.customerId, number: order.number },
    include: { items: { select: { productId: true, quantity: true } } },
  })
  const orderedQty = new Map<string, number>()
  for (const related of relatedOrders) {
    for (const line of related.items) {
      if (!line.productId) continue
      orderedQty.set(line.productId, (orderedQty.get(line.productId) ?? 0) + line.quantity)
    }
  }
  const snapshot = Array.isArray(refill.itemsJson) ? (refill.itemsJson as SnapshotItem[]) : []
  const missing = snapshot.some((item) => (orderedQty.get(item.productId) ?? 0) < item.quantity)
  if (!snapshot.length || missing) {
    throw new HttpError(400, 'This order does not match the approved refill')
  }

  await prisma.subscriptionRefillRequest.update({
    where: { id: refill.id },
    data: {
      status: 'ordered',
      orderedAt: new Date(),
      orderNumber: order.number,
      checkoutGroupId: order.checkoutGroupId ?? input.checkoutGroupId ?? '',
    },
  })
  return getRefill(input.customerId, input.id)
}

let schedulerRunning = false

export async function processDueSubscriptionRefills() {
  if (schedulerRunning) return { skipped: true, generated: 0 }
  schedulerRunning = true
  try {
    const due = await prisma.medicineSubscription.findMany({
      where: {
        status: 'active',
        nextRefillAt: { lte: new Date() },
      },
      select: { id: true },
      take: 50,
    })
    let generated = 0
    for (const row of due) {
      const before = await prisma.subscriptionRefillRequest.count({
        where: { subscriptionId: row.id, status: { in: [...OPEN_REFILL_STATUSES] } },
      })
      const refill = await generateRefillForSubscription(row.id)
      if (refill && before === 0) generated += 1
    }
    return { skipped: false, generated }
  } finally {
    schedulerRunning = false
  }
}

export function startSubscriptionRefillScheduler(intervalMs = 60_000) {
  const tick = () => {
    void processDueSubscriptionRefills().catch((error) => {
      const message = error instanceof Error ? error.message : String(error)
      console.error(
        '[subscription-refills]',
        message.includes('MedicineSubscription')
          ? 'Subscription tables are missing. Apply migration 20261221120000_medicine_subscriptions.'
          : message,
      )
    })
  }
  tick()
  return setInterval(tick, intervalMs)
}
