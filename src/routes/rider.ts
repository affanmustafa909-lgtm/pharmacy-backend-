import { Router, type Request } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import multer from 'multer'
import { amountsMatch, isCodPaymentLabel } from '../services/cod.js'
import {
  createCodCashSubmission,
  listRiderCodWallet,
  listRiderSubmissions,
} from '../services/codCash.js'
import { assertOtpReadyForDelivery, issueDeliveryOtp, verifyDeliveryOtp } from '../services/deliveryOtp.js'
import {
  assertProofReadyForDelivery,
  resolveProofFile,
  saveDeliveryProof,
} from '../services/deliveryProof.js'
import { assertStatusTransition } from '../services/orderStatus.js'
import { mapOrderDetail } from '../services/orders.js'
import { notifyCustomer } from '../services/notifications.js'
import { recordRiderEarning } from '../services/earnings.js'
import { awardDeliveryRewards } from '../services/loyalty.js'
import { listOrderMessages, postOrderMessage } from '../services/orderMessages.js'
import { dec, money } from '../services/money.js'
import { loadRiderOrder, requireRiderForUser } from '../services/riders.js'

const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
})

export const riderRouter = Router()

// Activity label used when a rider asks for an unassigned order
const REQUEST_LABEL = 'Rider requested order'

riderRouter.use(requireAuth, requireRole('RIDER'))

async function resolveRider(req: Request) {
  return requireRiderForUser(req.user!.id)
}

riderRouter.get('/me', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json({
      rider: {
        id: rider.id,
        name: rider.name,
        phone: rider.phone,
        vehicle: rider.vehicle,
        storeId: rider.storeId,
        storeName: rider.store?.name ?? '',
        storeAddress: rider.store?.address ?? '',
        isPrimary: rider.isPrimary,
      },
    })
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/orders', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const status = String(req.query.status ?? '').trim()
    const includeCompleted = String(req.query.includeCompleted ?? '') === '1'

    if (!rider.storeId) throw new HttpError(403, 'Your rider account is not assigned to a pharmacy yet')

    const orders = await prisma.order.findMany({
      where: {
        riderId: rider.id,
        storeId: rider.storeId,
        deliveryType: { not: 'pickup' },
        ...(status
          ? { status: status as never }
          : includeCompleted
            ? { status: { not: 'cancelled' } }
            : {
                status: {
                  in: ['placed', 'preparing', 'out_for_delivery'],
                },
              }),
      },
      include: {
        store: true,
        items: true,
        charges: true,
        rider: true,
        customer: { select: { name: true, phone: true } },
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })

    res.json({
      orders: orders.map((order) => ({
        ...mapOrderDetail(order),
        customerName: order.customer.name,
        customerPhone: order.customer.phone,
        lastMessage: order.messages[0]
          ? {
              body: order.messages[0].body,
              senderRole: order.messages[0].senderRole,
              createdAt: order.messages[0].createdAt.toISOString(),
            }
          : null,
        nextAction:
          order.status === 'placed'
            ? 'confirm'
            : order.status === 'preparing'
              ? 'pickup'
              : order.status === 'out_for_delivery'
                ? 'deliver'
                : null,
      })),
    })
  } catch (error) {
    next(error)
  }
})

/** Earnings and payout status for the signed-in rider (shown in the rider app). */
riderRouter.get('/earnings', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const rows = await prisma.riderEarning.findMany({
      where: { riderId: rider.id },
      orderBy: { createdAt: 'desc' },
      take: 100,
    })
    const total = (status: string) =>
      Math.round(
        rows.filter((row) => row.status === status).reduce((sum, row) => sum + Number(row.commission), 0) * 100,
      ) / 100
    res.json({
      summary: {
        pending: total('pending'),
        approved: total('approved'),
        rejected: total('rejected'),
        deliveries: rows.length,
      },
      earnings: rows.map((row) => ({
        id: row.id,
        orderNumber: row.orderNumber,
        deliveryFee: Number(row.deliveryFee),
        commission: Number(row.commission),
        status: row.status,
        settleDate: row.settleDate,
        decisionNote: row.decisionNote,
        createdAt: row.createdAt.toISOString(),
      })),
    })
  } catch (error) {
    next(error)
  }
})

/** Delivery orders of the rider's pharmacy that have no rider yet. */
riderRouter.get('/available-orders', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const orders = await prisma.order.findMany({
      where: {
        riderId: null,
        storeId: rider.storeId!,
        deliveryType: { not: 'pickup' },
        status: { in: ['placed', 'preparing'] },
      },
      include: { store: true, items: true, charges: true, rider: true, activities: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })
    res.json({
      orders: orders.map((order) => ({
        ...mapOrderDetail(order),
        requestedByMe: order.activities.some(
          (row) => row.label === REQUEST_LABEL && row.detail === rider.id,
        ),
      })),
    })
  } catch (error) {
    next(error)
  }
})

/** A rider asks to take an unassigned order. An admin still decides who gets it. */
riderRouter.post('/available-orders/:number/request', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const order = await prisma.order.findFirst({
      where: {
        number: String(req.params.number),
        riderId: null,
        storeId: rider.storeId!,
        deliveryType: { not: 'pickup' },
        status: { in: ['placed', 'preparing'] },
      },
      include: { activities: true },
    })
    if (!order) {
      throw new HttpError(409, 'This order is no longer available', 'STATUS_CONFLICT')
    }
    if (order.activities.some((row) => row.label === REQUEST_LABEL && row.detail === rider.id)) {
      throw new HttpError(409, 'You already requested this order. Wait for the admin to assign it.')
    }

    await prisma.orderActivity.create({
      data: {
        orderId: order.id,
        label: REQUEST_LABEL,
        detail: rider.id,
        actor: rider.name,
      },
    })
    await prisma.notice.create({
      data: {
        title: 'Rider requested an order',
        body: `${rider.name} asked to deliver ${order.number}. Assign the rider from Riders.`,
        at: 'Just now',
        page: 'orders',
      },
    }).catch(() => undefined)

    res.json({ requested: true, number: order.number })
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/orders/:number', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    res.json({
      ...mapOrderDetail(order),
      customerName: order.customer.name,
      customerPhone: order.customer.phone,
      nextAction:
        order.status === 'placed'
          ? 'confirm'
          : order.status === 'preparing'
            ? 'pickup'
            : order.status === 'out_for_delivery'
              ? 'deliver'
              : null,
    })
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/orders/:number/messages', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    const messages = await listOrderMessages(order.id)
    res.json({
      orderNumber: order.number,
      customerName: order.customer.name,
      customerPhone: order.customer.phone,
      messages,
    })
  } catch (error) {
    next(error)
  }
})

riderRouter.post('/orders/:number/messages', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z.object({ body: z.string().trim().min(1).max(500) }).parse(req.body)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    const message = await postOrderMessage({
      orderId: order.id,
      orderNumber: order.number,
      senderRole: 'rider',
      senderName: rider.name,
      body: body.body,
      customerId: order.customerId,
      riderId: rider.id,
      riderUserId: rider.userId,
    })
    res.status(201).json({ message })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Type a short message') : error)
  }
})

async function advanceRiderOrder(
  req: Request,
  nextStatus: 'preparing' | 'out_for_delivery' | 'delivered',
  activityLabel: string,
  customerMessage: { title: string; body: (number: string) => string },
) {
  const rider = await resolveRider(req)
  const order = await loadRiderOrder(String(req.params.number), rider.id)

  if (order.storeId !== rider.storeId) {
    throw new HttpError(403, 'This order belongs to a different pharmacy')
  }

  assertStatusTransition(order.deliveryType, order.status, nextStatus)

  // Optimistic lock: reject if admin (or another client) already changed status.
  const locked = await prisma.order.updateMany({
    where: { id: order.id, status: order.status, riderId: rider.id },
    data: { status: nextStatus },
  })
  if (locked.count !== 1) {
    throw new HttpError(
      409,
      'This order was updated elsewhere. Refresh and try again.',
      'STATUS_CONFLICT',
    )
  }

  const updated = await prisma.order.findUniqueOrThrow({
    where: { id: order.id },
    include: { items: true, charges: true, store: true, rider: true },
  })

  await prisma.orderActivity.create({
    data: {
      orderId: order.id,
      label: activityLabel,
      detail: rider.name,
      actor: rider.name,
    },
  })

  await notifyCustomer({
    customerId: order.customerId,
    type: 'order',
    title: customerMessage.title,
    body: customerMessage.body(order.number),
    data: { orderNumber: order.number, status: nextStatus },
  })

  return updated
}

riderRouter.post('/orders/:number/confirm', async (req, res, next) => {
  try {
    const updated = await advanceRiderOrder(req, 'preparing', 'Rider confirmed order', {
      title: 'Rider confirmed',
      body: (number) => `${number}: your rider confirmed and is heading to the pharmacy.`,
    })
    res.json(mapOrderDetail(updated))
  } catch (error) {
    next(error)
  }
})

/** Decline an assigned order while still `placed`. Does not cancel the customer order. */
riderRouter.post('/orders/:number/reject', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        reason: z.string().trim().min(3, 'Enter a rejection reason').max(300),
      })
      .parse(req.body)

    const order = await loadRiderOrder(String(req.params.number), rider.id)

    if (order.status !== 'placed') {
      throw new HttpError(
        400,
        order.status === 'preparing'
          ? 'This order was already confirmed and cannot be declined'
          : 'Only placed orders can be declined',
      )
    }

    if (order.storeId !== rider.storeId) {
      throw new HttpError(403, 'This order belongs to a different pharmacy')
    }

    const cleared = await prisma.order.updateMany({
      where: { id: order.id, status: 'placed', riderId: rider.id },
      data: { riderId: null },
    })
    if (cleared.count !== 1) {
      throw new HttpError(
        409,
        'This order was updated elsewhere. Refresh and try again.',
        'STATUS_CONFLICT',
      )
    }

    await prisma.orderActivity.create({
      data: {
        orderId: order.id,
        label: 'Rider declined assignment',
        detail: body.reason,
        actor: rider.name,
      },
    })

    await prisma.notice.create({
      data: {
        title: 'Delivery unassigned',
        body: `${order.number} was declined by ${rider.name}. Assign another rider.`,
        at: 'Just now',
        page: 'orders',
      },
    }).catch(() => undefined)

    const updated = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { items: true, charges: true, store: true, rider: true },
    })
    res.json(mapOrderDetail(updated))
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Enter a rejection reason') : error)
  }
})

riderRouter.post('/orders/:number/pickup', async (req, res, next) => {
  try {
    const updated = await advanceRiderOrder(
      req,
      'out_for_delivery',
      'Picked up medicine from pharmacy',
      {
        title: 'On the way',
        body: (number) => `${number}: medicine picked up — rider is on the way to you.`,
      },
    )
    res.json(mapOrderDetail(updated))
  } catch (error) {
    next(error)
  }
})

const EXCEPTION_REASONS = [
  'customer_unavailable',
  'incorrect_address',
  'customer_not_answering',
  'customer_refused',
  'order_damaged',
  'cannot_reach_destination',
  'other',
] as const

const EXCEPTION_COOLDOWN_MS = 5 * 60 * 1000

/** Report a delivery exception without marking the order delivered. */
riderRouter.post('/orders/:number/exception', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        reason: z.enum(EXCEPTION_REASONS),
        note: z.string().trim().max(500).optional(),
      })
      .parse(req.body)

    const order = await loadRiderOrder(String(req.params.number), rider.id)
    if (order.storeId !== rider.storeId) {
      throw new HttpError(403, 'This order belongs to a different pharmacy')
    }
    if (order.status === 'delivered' || order.status === 'collected' || order.status === 'cancelled') {
      throw new HttpError(400, 'This order is already closed and cannot take a delivery exception')
    }
    if (order.status !== 'preparing' && order.status !== 'out_for_delivery') {
      throw new HttpError(400, 'Report an exception after you confirm the assignment')
    }

    const recent = await prisma.orderActivity.findFirst({
      where: {
        orderId: order.id,
        label: 'Delivery exception',
        actor: rider.name,
        createdAt: { gte: new Date(Date.now() - EXCEPTION_COOLDOWN_MS) },
      },
      orderBy: { createdAt: 'desc' },
    })
    if (recent) {
      throw new HttpError(
        409,
        'An exception was already reported for this order. Wait a few minutes or contact admin.',
        'EXCEPTION_COOLDOWN',
      )
    }

    const reasonLabel = body.reason.replaceAll('_', ' ')
    const humanDetail = body.note?.trim()
      ? `${reasonLabel}: ${body.note.trim()}`
      : reasonLabel
    // Prefix embeds reporting rider id so admin history stays accurate after reassignment.
    const detail = `[rider:${rider.id}] ${humanDetail}`

    await prisma.orderActivity.create({
      data: {
        orderId: order.id,
        label: 'Delivery exception',
        detail,
        actor: rider.name,
      },
    })

    await prisma.notice
      .create({
        data: {
          title: `Delivery exception · ${order.number}`,
          body: `${rider.name}: ${humanDetail}`,
          at: 'Just now',
          page: 'riders',
        },
      })
      .catch(() => undefined)

    // Customer payload stays high-level — no internal reason codes.
    await notifyCustomer({
      customerId: order.customerId,
      type: 'order',
      title: 'Delivery update',
      body: `${order.number}: your rider reported a delivery issue. The pharmacy is reviewing it.`,
      data: { orderNumber: order.number, status: order.status, kind: 'delivery_exception' },
    }).catch(() => undefined)

    const refreshed = await loadRiderOrder(order.number, rider.id)
    res.json(mapOrderDetail(refreshed))
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, error.issues[0]?.message || 'Choose a valid exception reason')
        : error,
    )
  }
})

riderRouter.post('/orders/:number/deliver', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        collectedAmount: z.number().finite().nonnegative().optional(),
        note: z.string().trim().max(240).optional(),
      })
      .parse(req.body ?? {})

    const order = await loadRiderOrder(String(req.params.number), rider.id)
    if (order.storeId !== rider.storeId) {
      throw new HttpError(403, 'This order belongs to a different pharmacy')
    }
    assertStatusTransition(order.deliveryType, order.status, 'delivered')
    assertOtpReadyForDelivery(order)
    assertProofReadyForDelivery(order.id, order.deliveryProofs?.length ?? 0)

    const isCod = isCodPaymentLabel(order.paymentLabel)
    if (!isCod && body.collectedAmount != null) {
      throw new HttpError(400, 'This order is already paid online — COD collection is not allowed')
    }

    const now = new Date()
    if (isCod) {
      if (order.codCollectedAt || order.paymentStatus === 'paid') {
        throw new HttpError(409, 'COD for this order was already collected', 'COD_ALREADY_COLLECTED')
      }
      if (body.collectedAmount == null) {
        throw new HttpError(400, 'Enter the exact COD amount collected from the customer')
      }
      const expected =
        order.codExpectedAmount != null ? money(order.codExpectedAmount) : money(order.total)
      if (!amountsMatch(expected, body.collectedAmount)) {
        throw new HttpError(
          400,
          `Collected amount must equal the COD total ($${expected.toFixed(2)})`,
        )
      }

      const locked = await prisma.order.updateMany({
        where: {
          id: order.id,
          status: order.status,
          riderId: rider.id,
          paymentStatus: 'unpaid',
          codCollectedAt: null,
        },
        data: {
          status: 'delivered',
          paymentStatus: 'paid',
          deliveredAt: now,
          codCollectedAmount: dec(body.collectedAmount),
          codCollectedAt: now,
          codCollectionNote: body.note ?? '',
        },
      })
      if (locked.count !== 1) {
        throw new HttpError(
          409,
          'This order was updated elsewhere. Refresh and try again.',
          'STATUS_CONFLICT',
        )
      }

      await prisma.orderActivity.create({
        data: {
          orderId: order.id,
          label: 'Delivered to customer',
          detail: rider.name,
          actor: rider.name,
        },
      })
      await prisma.orderActivity.create({
        data: {
          orderId: order.id,
          label: 'COD collected',
          detail: `$${body.collectedAmount.toFixed(2)}${body.note ? ` — ${body.note}` : ''}`,
          actor: rider.name,
        },
      })
      await notifyCustomer({
        customerId: order.customerId,
        type: 'order',
        title: 'Delivered',
        body: `${order.number} was delivered. Thanks for ordering with Hera.`,
        data: { orderNumber: order.number, status: 'delivered' },
      })
    } else {
      const locked = await prisma.order.updateMany({
        where: { id: order.id, status: order.status, riderId: rider.id },
        data: { status: 'delivered', deliveredAt: now },
      })
      if (locked.count !== 1) {
        throw new HttpError(
          409,
          'This order was updated elsewhere. Refresh and try again.',
          'STATUS_CONFLICT',
        )
      }
      await prisma.orderActivity.create({
        data: {
          orderId: order.id,
          label: 'Delivered to customer',
          detail: rider.name,
          actor: rider.name,
        },
      })
      await notifyCustomer({
        customerId: order.customerId,
        type: 'order',
        title: 'Delivered',
        body: `${order.number} was delivered. Thanks for ordering with Hera.`,
        data: { orderNumber: order.number, status: 'delivered' },
      })
    }

    // Payout and loyalty bookkeeping must never block a completed delivery
    await recordRiderEarning(order.number).catch(() => undefined)
    await awardDeliveryRewards(order.number).catch(() => undefined)

    const updated = await loadRiderOrder(order.number, rider.id)
    res.json(mapOrderDetail(updated))
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, 'Enter a valid COD amount to complete delivery')
        : error,
    )
  }
})

riderRouter.post('/orders/:number/otp/request', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    if (order.storeId !== rider.storeId) {
      throw new HttpError(403, 'This order belongs to a different pharmacy')
    }
    const result = await issueDeliveryOtp({
      orderId: order.id,
      orderNumber: order.number,
      customerId: order.customerId,
      status: order.status,
    })
    await prisma.orderActivity.create({
      data: {
        orderId: order.id,
        label: 'Delivery OTP sent',
        detail: 'Customer notification channel',
        actor: rider.name,
      },
    })
    // Never return the OTP code to the rider.
    res.json(result)
  } catch (error) {
    next(error)
  }
})

riderRouter.post('/orders/:number/otp/verify', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z.object({ code: z.string().trim().min(4).max(12) }).parse(req.body)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    if (order.storeId !== rider.storeId) {
      throw new HttpError(403, 'This order belongs to a different pharmacy')
    }
    const result = await verifyDeliveryOtp({ orderId: order.id, code: body.code })
    await prisma.orderActivity.create({
      data: {
        orderId: order.id,
        label: 'Delivery OTP verified',
        detail: rider.name,
        actor: rider.name,
      },
    })
    const refreshed = await loadRiderOrder(order.number, rider.id)
    res.json({ ...result, order: mapOrderDetail(refreshed) })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Enter the delivery OTP') : error)
  }
})

riderRouter.post('/orders/:number/proof', (req, res, next) => {
  proofUpload.single('photo')(req, res, async (uploadError) => {
    try {
      if (uploadError) throw uploadError
      const rider = await resolveRider(req)
      const order = await loadRiderOrder(String(req.params.number), rider.id)
      if (order.storeId !== rider.storeId) {
        throw new HttpError(403, 'This order belongs to a different pharmacy')
      }
      if (order.status !== 'out_for_delivery' && order.status !== 'preparing') {
        throw new HttpError(400, 'Proof can only be uploaded for an active delivery')
      }
      if (!req.file) throw new HttpError(400, 'Attach a delivery photo')
      const proof = await saveDeliveryProof({
        orderId: order.id,
        riderId: rider.id,
        buffer: req.file.buffer,
        mimeType: req.file.mimetype,
        originalName: req.file.originalname,
      })
      await prisma.orderActivity.create({
        data: {
          orderId: order.id,
          label: 'Proof of delivery uploaded',
          detail: proof.id,
          actor: rider.name,
        },
      })
      const refreshed = await loadRiderOrder(order.number, rider.id)
      res.status(201).json({ proof, order: mapOrderDetail(refreshed) })
    } catch (error) {
      next(error)
    }
  })
})

riderRouter.get('/orders/:number/proof/:proofId', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    const proof = await prisma.deliveryProof.findFirst({
      where: { id: req.params.proofId, orderId: order.id, riderId: rider.id },
    })
    if (!proof) throw new HttpError(404, 'Proof not found')
    const fullPath = await resolveProofFile(proof.storageKey)
    res.setHeader('Cache-Control', 'private, no-store')
    res.type(proof.mimeType)
    res.sendFile(fullPath)
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/cod/wallet', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json(await listRiderCodWallet(rider.id))
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/cod/submissions', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json({ submissions: await listRiderSubmissions(rider.id) })
  } catch (error) {
    next(error)
  }
})

riderRouter.post('/cod/submissions', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    if (!rider.storeId) throw new HttpError(403, 'Rider is not assigned to a pharmacy')
    const body = z
      .object({
        orderNumbers: z.array(z.string().trim().min(1)).min(1).max(50),
        note: z.string().trim().max(300).optional(),
      })
      .parse(req.body)
    const submission = await createCodCashSubmission({
      riderId: rider.id,
      storeId: rider.storeId,
      orderNumbers: body.orderNumbers,
      note: body.note,
    })
    res.status(201).json({ submission })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Select collected COD orders to submit') : error)
  }
})

riderRouter.get('/notifications', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const notifications = await prisma.riderNotification.findMany({
      where: { riderId: rider.id },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })
    const unreadCount = await prisma.riderNotification.count({
      where: { riderId: rider.id, read: false },
    })
    res.json({
      unreadCount,
      notifications: notifications.map((item) => ({
        id: item.id,
        type: item.type,
        title: item.title,
        body: item.body,
        data: item.data,
        read: item.read,
        createdAt: item.createdAt.toISOString(),
      })),
    })
  } catch (error) {
    next(error)
  }
})

riderRouter.post('/notifications/read', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        ids: z.array(z.string()).optional(),
        all: z.boolean().optional(),
      })
      .parse(req.body)

    if (body.all) {
      await prisma.riderNotification.updateMany({
        where: { riderId: rider.id, read: false },
        data: { read: true },
      })
    } else if (body.ids?.length) {
      await prisma.riderNotification.updateMany({
        where: { riderId: rider.id, id: { in: body.ids } },
        data: { read: true },
      })
    }

    res.json({ ok: true })
  } catch (error) {
    next(error)
  }
})

/** Register / refresh an FCM device token for this authenticated rider. */
riderRouter.post('/push-token', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        token: z.string().trim().min(20).max(4096),
        platform: z.enum(['android', 'ios']).optional(),
      })
      .parse(req.body)

    const platform = body.platform ?? 'android'
    const saved = await prisma.riderDeviceToken.upsert({
      where: { token: body.token },
      create: {
        riderId: rider.id,
        token: body.token,
        platform,
      },
      update: {
        riderId: rider.id,
        platform,
      },
    })

    res.json({
      ok: true,
      id: saved.id,
      platform: saved.platform,
      updatedAt: saved.updatedAt.toISOString(),
    })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Invalid push token') : error)
  }
})

/** Invalidate one token or all tokens for this rider (logout / refresh). */
riderRouter.delete('/push-token', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        token: z.string().trim().min(20).max(4096).optional(),
        all: z.boolean().optional(),
      })
      .parse(req.body ?? {})

    if (body.token) {
      await prisma.riderDeviceToken.deleteMany({
        where: { riderId: rider.id, token: body.token },
      })
    } else if (body.all !== false) {
      await prisma.riderDeviceToken.deleteMany({ where: { riderId: rider.id } })
    }

    res.json({ ok: true })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Invalid push token request') : error)
  }
})

const locationSchema = z.object({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
})

/** Live GPS ping from the rider device. */
riderRouter.post('/location', async (req, res, next) => {
  try {
    const { locationFreshness } = await import('../services/locationFreshness.js')
    const rider = await resolveRider(req)
    const body = locationSchema.parse(req.body)
    const now = new Date()
    await prisma.rider.update({
      where: { id: rider.id },
      data: {
        lastLat: body.latitude,
        lastLng: body.longitude,
        lastLocationAt: now,
      },
    })
    const freshest = locationFreshness({
      latitude: body.latitude,
      longitude: body.longitude,
      recordedAt: now,
    })
    res.json({
      ok: true,
      latitude: body.latitude,
      longitude: body.longitude,
      recordedAt: now.toISOString(),
      freshness: freshest.freshness,
      stale: freshest.stale,
    })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Valid latitude and longitude are required') : error)
  }
})

riderRouter.get('/location', async (req, res, next) => {
  try {
    const { locationFreshness } = await import('../services/locationFreshness.js')
    const rider = await resolveRider(req)
    const freshest = locationFreshness({
      latitude: rider.lastLat,
      longitude: rider.lastLng,
      recordedAt: rider.lastLocationAt,
    })
    res.json({
      latitude: freshest.hasCoords ? rider.lastLat : null,
      longitude: freshest.hasCoords ? rider.lastLng : null,
      recordedAt: rider.lastLocationAt?.toISOString() ?? null,
      freshness: freshest.freshness,
      stale: freshest.stale,
      ageMs: freshest.ageMs,
    })
  } catch (error) {
    next(error)
  }
})
