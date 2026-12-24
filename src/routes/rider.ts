import { Router, type Request } from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { checkPassword, hashPassword } from '../lib/auth.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import multer from 'multer'
import { amountsMatch, verifyOrderPaymentForDelivery } from '../services/cod.js'
import {
  createCodCashSubmission,
  createRiderDailySettlement,
  getRiderDailySettlementPreview,
  listRiderCodWallet,
  listRiderDailySettlements,
  listRiderSubmissions,
  refreshCodSettlementSnapshot,
  resolveRiderCodStore,
  withCodRiderLock,
} from '../services/codCash.js'
import {
  createRiderDiscrepancy,
  listRiderDiscrepancies,
  resolveDiscrepancyEvidenceFile,
} from '../services/codDiscrepancy.js'
import {
  assertOtpReadyForDelivery,
  getDeliveryOtpPublicStatus,
  issueDeliveryOtp,
  markRiderArrivedAndIssueOtp,
  verifyDeliveryOtp,
} from '../services/deliveryOtp.js'
import {
  assertProofReadyForDelivery,
  countPodEvidence,
  resolveProofFile,
  saveDeliveryProof,
  type ProofKind,
} from '../services/deliveryProof.js'
import { assertStatusTransition } from '../services/orderStatus.js'
import { mapOrderDetail } from '../services/orders.js'
import {
  listScopedRiderNotifications,
  notifyCustomer,
  notifyRiderInbox,
  revokeActionableRiderOrderNotifications,
} from '../services/notifications.js'
import { listOrderMessages, postOrderMessage } from '../services/orderMessages.js'
import { formatAppMoney, getActiveCurrencyConfig } from '../services/currency.js'
import { dec, money } from '../services/money.js'
import {
  buildRiderDashboard,
  buildRiderEarnings,
  buildRiderHistory,
  buildRiderPerformanceAnalytics,
  mapRiderProfile,
  type EarningsRange,
} from '../services/riderOps.js'
import { loadRiderOrder, requireRiderForUser, riderOrderDetailInclude } from '../services/riders.js'
import { assertPickupVerified, rejectRiderPickupPackage, verifyRiderPickupCode } from '../services/pickupVerify.js'
import { acceptParcelHandover, cancelParcelHandover, closeParcel, recordParcelPickup, requestParcelHandover } from '../services/parcelCustody.js'
import { listAvailableNetworkRiders } from '../services/networkRiders.js'
import { writeAudit } from '../services/permissions.js'
import { listRiderEarnings, postRiderDeliveryEarningForOrder } from '../services/riderEarnings.js'
import { getRiderReviewSummary, listRiderReviews } from '../services/riderReviews.js'
import {
  expireRiderDeliveryOffers,
  getRiderOfferSummary,
  respondToRiderDeliveryOffer,
} from '../services/riderOffers.js'

const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
})

const profilePhotoDir = path.resolve('uploads/profiles')
const riderDocDir = path.resolve('uploads/riders')
fs.mkdirSync(profilePhotoDir, { recursive: true })
fs.mkdirSync(riderDocDir, { recursive: true })

const profilePhotoUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, profilePhotoDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase() || '.jpg'
      cb(null, `rider-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`)
    },
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
})

const riderDocUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, riderDocDir),
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname || '').toLowerCase() || '.jpg'
      cb(null, `doc-${Date.now()}-${Math.random().toString(36).slice(2)}${ext}`)
    },
  }),
  limits: { fileSize: 8 * 1024 * 1024 },
})

export const riderRouter = Router()

riderRouter.use(requireAuth, requireRole('RIDER'))

async function resolveRider(req: Request) {
  return requireRiderForUser(req.user!.id)
}

async function loadFullRiderProfile(userId: string) {
  const rider = await prisma.rider.findFirst({
    where: { userId },
    include: {
      store: { select: { name: true, address: true, phone: true } },
      user: { select: { email: true, profilePhoto: true, createdAt: true, phone: true } },
    },
  })
  if (!rider) throw new HttpError(403, 'No rider profile is linked to this account')
  return rider
}

riderRouter.get('/me', async (req, res, next) => {
  try {
    await resolveRider(req)
    const rider = await loadFullRiderProfile(req.user!.id)
    res.json({ rider: mapRiderProfile(rider) })
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/dashboard', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const dashboard = await buildRiderDashboard(rider.id)
    res.json({ dashboard })
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/earnings', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const range = String(req.query.range || 'month') as EarningsRange
    const allowed: EarningsRange[] = ['today', 'yesterday', 'week', 'month', 'lifetime', 'custom']
    if (!allowed.includes(range)) throw new HttpError(400, 'Invalid earnings range')
    try {
      const earnings = await buildRiderEarnings(
        rider.id,
        range,
        req.query.from ? String(req.query.from) : undefined,
        req.query.to ? String(req.query.to) : undefined,
      )
      res.json({ earnings })
    } catch (error) {
      throw error instanceof Error && /Custom range/.test(error.message)
        ? new HttpError(400, error.message)
        : error
    }
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/analytics', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const range = String(req.query.range || 'month')
    const allowed = ['today', 'yesterday', 'week', 'month', 'lifetime', 'custom']
    if (!allowed.includes(range)) throw new HttpError(400, 'Invalid analytics range')
    const analytics = await buildRiderPerformanceAnalytics(
      rider.id,
      range as EarningsRange,
      req.query.from ? String(req.query.from) : undefined,
      req.query.to ? String(req.query.to) : undefined,
    )
    res.json({ analytics })
  } catch (error) {
    next(error instanceof Error && /Custom range/.test(error.message)
      ? new HttpError(400, error.message)
      : error)
  }
})

riderRouter.get('/earnings-ledger', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json(await listRiderEarnings(rider.id, Number(req.query.page || 1), Number(req.query.limit || 20)))
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/offers', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    await expireRiderDeliveryOffers(rider.id)
    const [offers, summary] = await Promise.all([
      prisma.riderDeliveryOffer.findMany({
        where: { riderId: rider.id },
        include: { order: { select: { number: true, status: true, addressLine: true, customer: { select: { name: true } } } } },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      getRiderOfferSummary(rider.id),
    ])
    res.json({
      summary,
      offers: offers.map((offer) => ({
        id: offer.id,
        orderNumber: offer.order.number,
        status: offer.status,
        expiresAt: offer.expiresAt.toISOString(),
        notifiedAt: offer.notifiedAt?.toISOString() ?? null,
        acceptedAt: offer.acceptedAt?.toISOString() ?? null,
        rejectedAt: offer.rejectedAt?.toISOString() ?? null,
        expiredAt: offer.expiredAt?.toISOString() ?? null,
        cancelledAt: offer.cancelledAt?.toISOString() ?? null,
        reassignedAt: offer.reassignedAt?.toISOString() ?? null,
        responseNote: offer.responseNote,
        customerName: offer.order.customer.name,
        addressLine: offer.order.addressLine,
      })),
    })
  } catch (error) {
    next(error)
  }
})

riderRouter.post('/offers/:offerId/respond', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z.object({
      response: z.enum(['accepted', 'rejected']),
      note: z.string().trim().max(500).optional(),
    }).parse(req.body)
    const offer = await respondToRiderDeliveryOffer({
      offerId: req.params.offerId,
      riderId: rider.id,
      response: body.response,
      note: body.note,
    })
    res.json({ ok: true, offer })
  } catch (error) {
    next(error instanceof z.ZodError
      ? new HttpError(400, error.issues[0]?.message || 'Invalid offer response')
      : error)
  }
})

riderRouter.get('/reviews', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const summary = await getRiderReviewSummary(rider.id)
    const reviews = await listRiderReviews(
      rider.id,
      Number(req.query.page || 1),
      Number(req.query.limit || 20),
    )
    res.json({ summary, ...reviews })
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/history', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const history = await buildRiderHistory(rider.id, rider.name, {
      status: req.query.status ? String(req.query.status) : 'all',
      from: req.query.from ? String(req.query.from) : undefined,
      to: req.query.to ? String(req.query.to) : undefined,
    })
    res.json(history)
  } catch (error) {
    next(error)
  }
})

riderRouter.patch('/availability', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        online: z.boolean().optional(),
        onBreak: z.boolean().optional(),
      })
      .refine((value) => value.online !== undefined || value.onBreak !== undefined, {
        message: 'Send online and/or onBreak',
      })
      .parse(req.body)

    const {
      getOpenDutyShift,
      startDutyBreak,
      endDutyBreak,
      endDutyShift,
    } = await import('../services/riderDutyShifts.js')

    // Keep Home/Profile availability toggles aligned with duty shift / break rows.
    if (body.onBreak === true) {
      await startDutyBreak(rider.id)
    } else if (body.onBreak === false) {
      const open = await getOpenDutyShift(rider.id)
      if (open?.status === 'on_break') {
        await endDutyBreak(rider.id)
      }
    }

    if (body.online === false) {
      const open = await getOpenDutyShift(rider.id)
      if (open) {
        // Going offline ends the open duty shift so hours stay accurate and auto-assign stops.
        await endDutyShift(rider.id)
      } else {
        await prisma.rider.update({
          where: { id: rider.id },
          data: { isOnline: false, onBreak: false },
        })
      }
    } else if (body.online === true) {
      const open = await getOpenDutyShift(rider.id)
      if (!open) {
        throw new HttpError(
          400,
          'Start a duty shift before going online.',
          'SHIFT_REQUIRED',
        )
      }
      if (open.status === 'on_break') {
        await endDutyBreak(rider.id)
      } else {
        await prisma.rider.update({
          where: { id: rider.id },
          data: { isOnline: true, onBreak: false },
        })
      }
    }

    const updated = await prisma.rider.findUniqueOrThrow({
      where: { id: rider.id },
      select: { id: true, isOnline: true, onBreak: true },
    })
    res.json({
      ok: true,
      online: updated.isOnline,
      onBreak: updated.onBreak,
      mode: !updated.isOnline ? 'offline' : updated.onBreak ? 'break' : 'online',
    })
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, 'Send online and/or onBreak boolean values')
        : error,
    )
  }
})

/** Desk support request — creates an admin notice; never invents a ticket system. */
riderRouter.post('/support', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        subject: z.string().trim().min(3).max(120),
        message: z.string().trim().min(5).max(1000),
      })
      .parse(req.body)

    const storeName = rider.store?.name || 'Pharmacy'
    await prisma.notice.create({
      data: {
        title: `Rider support · ${rider.name}`,
        body: `[${storeName}] ${body.subject}\n\n${body.message}\n\nPhone: ${rider.phone || 'n/a'}`,
        at: 'Just now',
        page: 'riders',
      },
    })

    await prisma.riderNotification.create({
      data: {
        riderId: rider.id,
        userId: rider.userId,
        type: 'support',
        title: 'Support request sent',
        body: `Your message “${body.subject}” was sent to the pharmacy desk.`,
        data: { subject: body.subject, action: 'support_sent' },
      },
    })

    res.status(201).json({ ok: true, message: 'Support request sent to the pharmacy desk' })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Enter a subject and message') : error)
  }
})

riderRouter.patch('/me', async (req, res, next) => {
  try {
    await resolveRider(req)
    const body = z
      .object({
        name: z.string().trim().min(2).max(80).optional(),
        email: z.string().trim().email().max(120).optional(),
        address: z.string().trim().max(240).optional(),
        vehicle: z.string().trim().min(2).max(40).optional(),
        vehicleRegistration: z.string().trim().max(40).optional(),
        emergencyContact: z.string().trim().max(80).optional(),
        emergencyPhone: z.string().trim().max(40).optional(),
      })
      .parse(req.body)

    if (Object.keys(body).length === 0) {
      throw new HttpError(400, 'Provide at least one field to update')
    }

    const rider = await loadFullRiderProfile(req.user!.id)
    if (body.email && rider.user) {
      const nextEmail = body.email.toLowerCase()
      if (nextEmail !== rider.user.email) {
        const taken = await prisma.user.findUnique({ where: { email: nextEmail } })
        if (taken) throw new HttpError(409, 'That email address is already in use')
      }
    }

    await prisma.$transaction(async (tx) => {
      await tx.rider.update({
        where: { id: rider.id },
        data: {
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.address !== undefined ? { address: body.address } : {}),
          ...(body.vehicle !== undefined ? { vehicle: body.vehicle } : {}),
          ...(body.vehicleRegistration !== undefined
            ? { vehicleRegistration: body.vehicleRegistration }
            : {}),
          ...(body.emergencyContact !== undefined ? { emergencyContact: body.emergencyContact } : {}),
          ...(body.emergencyPhone !== undefined ? { emergencyPhone: body.emergencyPhone } : {}),
        },
      })
      if (rider.userId && (body.name !== undefined || body.email !== undefined)) {
        await tx.user.update({
          where: { id: rider.userId },
          data: {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.email !== undefined ? { email: body.email.toLowerCase() } : {}),
          },
        })
      }
    })

    // Vehicle registration changes are visible to admin; do not silently invent re-approval.
    if (body.vehicleRegistration !== undefined && body.vehicleRegistration !== rider.vehicleRegistration) {
      await prisma.notice.create({
        data: {
          title: 'Rider vehicle registration updated',
          body: `${rider.name} updated vehicle registration to “${body.vehicleRegistration || '—'}”.`,
          at: 'Just now',
          page: 'riders',
        },
      }).catch(() => undefined)
    }

    const refreshed = await loadFullRiderProfile(req.user!.id)
    res.json({ rider: mapRiderProfile(refreshed) })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check profile details') : error)
  }
})

riderRouter.post('/me/password', async (req, res, next) => {
  try {
    await resolveRider(req)
    const body = z
      .object({
        currentPassword: z.string().min(1),
        newPassword: z.string().min(8).max(120),
      })
      .parse(req.body)
    const user = await prisma.user.findUnique({ where: { id: req.user!.id } })
    if (!user) throw new HttpError(401, 'Sign in required')
    if (!(await checkPassword(body.currentPassword, user.passwordHash))) {
      throw new HttpError(401, 'Current password is incorrect', 'INVALID_CREDENTIALS')
    }
    await prisma.user.update({
      where: { id: user.id },
      data: {
        passwordHash: await hashPassword(body.newPassword),
        passwordResetToken: null,
        passwordResetExpires: null,
      },
    })
    await writeAudit({
      actorId: user.id,
      action: 'rider.password_change',
      detail: 'Rider changed their password',
      meta: { source: 'rider_app' },
    }).catch(() => undefined)
    res.json({ ok: true, message: 'Password updated' })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Check password details') : error)
  }
})

riderRouter.post('/me/photo', profilePhotoUpload.single('photo'), async (req, res, next) => {
  try {
    await resolveRider(req)
    if (!req.file) throw new HttpError(400, 'Please select a profile photo')
    try {
      await prisma.user.update({
        where: { id: req.user!.id },
        data: { profilePhoto: `/uploads/profiles/${req.file.filename}` },
      })
      const refreshed = await loadFullRiderProfile(req.user!.id)
      res.json({ rider: mapRiderProfile(refreshed) })
    } catch (error) {
      await fs.promises.unlink(req.file.path).catch(() => undefined)
      throw error
    }
  } catch (error) {
    next(error)
  }
})

riderRouter.post(
  '/me/documents',
  riderDocUpload.fields([
    { name: 'idDocument', maxCount: 1 },
    { name: 'licenseDocument', maxCount: 1 },
    { name: 'vehicleDocument', maxCount: 1 },
  ]),
  async (req, res, next) => {
    try {
      const rider = await resolveRider(req)
      const files = req.files as Record<string, Express.Multer.File[]> | undefined
      const idDoc = files?.idDocument?.[0]
      const licenseDoc = files?.licenseDocument?.[0]
      const vehicleDoc = files?.vehicleDocument?.[0]
      if (!idDoc && !licenseDoc && !vehicleDoc) {
        throw new HttpError(400, 'Attach at least one document to upload')
      }

      const data: {
        idDocumentUrl?: string
        licenseDocumentUrl?: string
        vehicleDocumentUrl?: string
        approvalStatus?: 'pending'
        active?: boolean
        isOnline?: boolean
        onBreak?: boolean
      } = {}
      if (idDoc) data.idDocumentUrl = `/uploads/riders/${idDoc.filename}`
      if (licenseDoc) data.licenseDocumentUrl = `/uploads/riders/${licenseDoc.filename}`
      if (vehicleDoc) data.vehicleDocumentUrl = `/uploads/riders/${vehicleDoc.filename}`

      // ID/license replacements require re-approval so stale approved docs cannot stay assignable.
      if (idDoc || licenseDoc) {
        data.approvalStatus = 'pending'
        data.active = false
        data.isOnline = false
        data.onBreak = false
      }

      await prisma.rider.update({ where: { id: rider.id }, data })
      await prisma.notice.create({
        data: {
          title: 'Rider documents updated',
          body: `${rider.name} uploaded updated rider documents for review.`,
          at: 'Just now',
          page: 'riders',
        },
      }).catch(() => undefined)

      const refreshed = await loadFullRiderProfile(req.user!.id)
      res.json({
        rider: mapRiderProfile(refreshed),
        message:
          idDoc || licenseDoc
            ? 'Documents saved. Your account is pending admin re-approval before new assignments.'
            : 'Documents saved. Admin can review them in Rider Management.',
      })
    } catch (error) {
      next(error)
    }
  },
)

riderRouter.get('/orders', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const status = String(req.query.status ?? '').trim()
    const includeCompleted = String(req.query.includeCompleted ?? '') === '1'

    const orders = await prisma.order.findMany({
      where: {
        riderId: rider.id,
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
        parcel: { select: { state: true } },
        items: riderOrderDetailInclude.items,
        charges: true,
        rider: true,
        customer: { select: { name: true, phone: true } },
        deliveryProofs: riderOrderDetailInclude.deliveryProofs,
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
                ? order.parcel?.state === 'assigned_unverified' ? 'pickup' : 'deliver'
                : null,
      })),
    })
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/orders/:number', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    const relatedOrders = order.checkoutGroupId ? await prisma.order.findMany({
      where: { checkoutGroupId: order.checkoutGroupId, riderId: rider.id },
      select: { number: true, status: true, store: { select: { name: true } } },
      orderBy: { number: 'asc' },
    }) : []
    const parcel = await prisma.deliveryParcel.findUnique({
      where: { orderId: order.id },
      include: {
        currentRider: { select: { id: true, name: true } },
        events: { orderBy: { createdAt: 'asc' }, select: {
          id: true, kind: true, fromRiderId: true, toRiderId: true, reason: true, createdAt: true,
        } },
      },
    })
    const detail = mapOrderDetail(order)
    const legacyNeedsVerification = parcel?.state === 'assigned_unverified' && (
      !order.pickupVerifiedAt || order.pickupVerifiedAt < parcel.createdAt ||
      order.pickupVerifiedByRiderId !== rider.id || !order.pickupQuantityVerified
    )
    res.json({
      ...detail,
      pickupVerification: legacyNeedsVerification && detail.pickupVerification
        ? { ...detail.pickupVerification, verified: false, verifiedAt: null }
        : detail.pickupVerification,
      parcelCustody: parcel ? {
        state: parcel.state,
        currentRider: parcel.currentRider,
        pickedUpAt: parcel.pickedUpAt?.toISOString() ?? null,
        closedAt: parcel.closedAt?.toISOString() ?? null,
        history: parcel.events.map(event => ({
          id: event.id, kind: event.kind, fromRiderId: event.fromRiderId, toRiderId: event.toRiderId,
          reason: event.reason, createdAt: event.createdAt.toISOString(),
        })),
      } : null,
      relatedOrders: relatedOrders.map((row) => ({ number: row.number, status: row.status, storeName: row.store.name })),
      customerName: order.customer.name,
      customerPhone: order.customer.phone,
      nextAction:
        order.status === 'placed'
          ? 'confirm'
          : order.status === 'preparing'
            ? 'pickup'
            : order.status === 'out_for_delivery'
              ? parcel?.state === 'assigned_unverified' ? 'pickup' : 'deliver'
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
    // Keep chat open through pickup / en-route; only close after delivery or cancel.
    if (['delivered', 'cancelled'].includes(order.status)) {
      throw new HttpError(409, 'Chat is closed for completed or cancelled orders')
    }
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
    include: riderOrderDetailInclude,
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
        // Tag rider id so declined history stays owned after riderId is cleared.
        actor: `[rider:${rider.id}] ${rider.name}`,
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

    await revokeActionableRiderOrderNotifications(rider.id, order.number).catch(() => undefined)

    const updated = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: { items: true, charges: true, store: true, rider: true },
    })
    res.json(mapOrderDetail(updated))
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Enter a rejection reason') : error)
  }
})

/**
 * Pharmacy handover barcode/QR verification for the assigned rider only.
 * Must match this order number or an authorized line-item SKU/barcode.
 */
riderRouter.post('/orders/:number/verify-pickup', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        code: z.string().trim().min(1).max(120),
        packageId: z.string().trim().min(1).max(120).optional(),
        itemQuantities: z
          .array(
            z.object({
              sku: z.string().trim().max(120).optional(),
              productId: z.string().trim().max(120).nullable().optional(),
              actualQuantity: z.number().int().min(0).max(10000),
            }),
          )
          .min(1)
          .max(200),
        condition: z.enum(['intact', 'damaged']).optional(),
      })
      .parse(req.body)

    const result = await verifyRiderPickupCode({
      riderId: rider.id,
      riderName: rider.name,
      riderStoreId: rider.storeId!,
      orderNumber: String(req.params.number),
      code: body.code,
      packageId: body.packageId,
      itemQuantities: body.itemQuantities,
      condition: body.condition,
    })

    res.json({
      ok: true,
      alreadyVerified: result.alreadyVerified,
      matched: result.matched,
      verifiedAt: result.verifiedAt,
      order: {
        ...mapOrderDetail(result.order),
        customerName: result.order.customer.name,
        customerPhone: result.order.customer.phone,
        nextAction:
          result.order.status === 'placed'
            ? 'confirm'
            : result.order.status === 'preparing'
              ? 'pickup'
              : result.order.status === 'out_for_delivery'
                ? 'deliver'
                : null,
      },
    })
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, error.issues[0]?.message || 'Enter a pickup barcode or order number')
        : error,
    )
  }
})

riderRouter.post('/orders/:number/reject-pickup', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        reason: z.string().trim().min(3, 'Enter a rejection reason').max(300),
        packageId: z.string().trim().max(120).optional(),
        condition: z.enum(['intact', 'damaged']).optional(),
        note: z.string().trim().max(500).optional(),
      })
      .parse(req.body)

    const result = await rejectRiderPickupPackage({
      riderId: rider.id,
      riderName: rider.name,
      riderStoreId: rider.storeId!,
      orderNumber: String(req.params.number),
      reason: body.reason,
      packageId: body.packageId,
      condition: body.condition,
      note: body.note,
    })

    await writeAudit({
      actorId: req.user!.id,
      storeId: rider.storeId!,
      action: 'order.pickup_rejected',
      detail: `Rider ${rider.name} rejected pickup for ${result.order.number}: ${body.reason}`,
      meta: { rejectionId: result.rejection.id, packageId: result.rejection.packageId },
    }).catch(() => undefined)

    res.status(201).json({
      ok: true,
      rejection: result.rejection,
      order: {
        ...mapOrderDetail(result.order),
        customerName: result.order.customer.name,
        customerPhone: result.order.customer.phone,
        nextAction: null,
      },
    })
  } catch (error) {
    next(
      error instanceof z.ZodError
        ? new HttpError(400, error.issues[0]?.message || 'Enter a valid pickup rejection reason')
        : error,
    )
  }
})

riderRouter.post('/orders/:number/pickup', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    assertPickupVerified(order)

    await prisma.$transaction(async (tx) => {
      await recordParcelPickup(tx, order.id, rider.id)
      await tx.orderActivity.create({ data: {
        orderId: order.id, label: 'Picked up medicine from pharmacy', detail: rider.name, actor: rider.name,
      } })
    })
    const updated = await loadRiderOrder(order.number, rider.id)
    await notifyCustomer({ customerId: order.customerId, type: 'order', title: 'On the way',
      body: `${order.number}: medicine picked up from pharmacy.`, data: { orderNumber: order.number, status: 'out_for_delivery' },
    }).catch(() => undefined)
    res.json(mapOrderDetail(updated))
  } catch (error) {
    next(error)
  }
})

riderRouter.post('/orders/:number/handover', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    const body = z.object({ toRiderId: z.string().min(1), reason: z.string().trim().min(3).max(500) }).parse(req.body)
    const { transfer, created } = await requestParcelHandover(order.id, rider.id, body.toRiderId, body.reason)
    if (created) {
      const target = await prisma.rider.findUnique({ where: { id: body.toRiderId }, select: { userId: true } })
      await notifyRiderInbox({ riderId: body.toRiderId, userId: target?.userId, type: 'handover',
        title: 'Parcel handover requested', body: `Confirm receipt of ${order.number} in Parcel handovers.`,
        data: { handoverId: transfer.id },
      }).catch(() => undefined)
    }
    res.status(created ? 201 : 200).json({ handover: transfer })
  } catch (error) { next(error) }
})

riderRouter.get('/handovers', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const handovers = await prisma.parcelHandover.findMany({
      where: { OR: [{ fromRiderId: rider.id }, { toRiderId: rider.id }] },
      include: {
        fromRider: { select: { id: true, name: true } },
        toRider: { select: { id: true, name: true } },
        parcel: {
          include: {
            currentRider: { select: { id: true, name: true } },
            order: { select: { number: true, status: true, store: { select: { id: true, name: true } } } },
          },
        },
      },
      orderBy: { createdAt: 'desc' }, take: 100,
    })
    res.json({ handovers: handovers.map((row) => ({
      ...row,
      direction: row.toRiderId === rider.id ? 'incoming' : 'outgoing',
      canAccept: row.toRiderId === rider.id && row.status === 'pending',
    })) })
  } catch (error) { next(error) }
})

riderRouter.get('/handover-riders', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json({ riders: (await listAvailableNetworkRiders()).filter((row) => row.id !== rider.id) })
  } catch (error) { next(error) }
})

riderRouter.post('/handovers/:id/accept', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json({ handover: await acceptParcelHandover(String(req.params.id), rider.id) })
  } catch (error) { next(error) }
})

riderRouter.post('/handovers/:id/cancel', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json({ handover: await cancelParcelHandover(String(req.params.id), rider.id) })
  } catch (error) { next(error) }
})

const EXCEPTION_REASONS = [
  'customer_unavailable',
  'incorrect_address',
  'customer_not_answering',
  'customer_refused',
  'damaged_package',
  'order_damaged',
  'pharmacy_delay',
  'cannot_reach_destination',
  'other',
] as const

const EXCEPTION_COOLDOWN_MS = 5 * 60 * 1000

function parseOptionalCoords(rawLat: unknown, rawLng: unknown): { lat: number | null; lng: number | null } {
  const hasLat = rawLat !== undefined && rawLat !== null && String(rawLat).trim() !== ''
  const hasLng = rawLng !== undefined && rawLng !== null && String(rawLng).trim() !== ''
  if (!hasLat && !hasLng) return { lat: null, lng: null }
  if (hasLat !== hasLng) {
    throw new HttpError(400, 'Both latitude and longitude are required when providing GPS coordinates')
  }
  const lat = Number(rawLat)
  const lng = Number(rawLng)
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new HttpError(400, 'Invalid GPS coordinates')
  }
  return { lat, lng }
}

/** Report a delivery exception without marking the order delivered. */
riderRouter.post('/orders/:number/exception', (req, res, next) => {
  const run = async () => {
    try {
      const rider = await resolveRider(req)
      const body = z
        .object({
          reason: z.enum(EXCEPTION_REASONS),
          note: z.string().trim().max(500).optional(),
        })
        .parse({
          reason: req.body?.reason,
          note: typeof req.body?.note === 'string' ? req.body.note : undefined,
        })
      const coords = parseOptionalCoords(req.body?.lat, req.body?.lng)

      const order = await loadRiderOrder(String(req.params.number), rider.id)
      if (
        order.status === 'delivered' ||
        order.status === 'collected' ||
        order.status === 'cancelled' ||
        order.status === 'returned_to_pharmacy'
      ) {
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

      const proof = req.file
        ? await saveDeliveryProof({
            orderId: order.id,
            riderId: rider.id,
            buffer: req.file.buffer,
            mimeType: req.file.mimetype,
            kind: 'exception_evidence',
            lat: coords.lat,
            lng: coords.lng,
            note: humanDetail,
            addressJson: order.addressJson,
          })
        : null

      const tags = [`[rider:${rider.id}]`]
      if (proof) tags.push(`[proof:${proof.id}]`)
      if (coords.lat != null && coords.lng != null) {
        tags.push(`[gps:${coords.lat.toFixed(6)},${coords.lng.toFixed(6)}]`)
      }
      // Prefix embeds reporting rider id, proof id, and GPS so admin history stays accurate.
      const detail = `${tags.join(' ')} ${humanDetail}`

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
  }

  if (req.is('multipart/form-data')) {
    proofUpload.single('photo')(req, res, (uploadError) => {
      if (uploadError) {
        next(uploadError)
        return
      }
      void run()
    })
  } else {
    void run()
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
    assertStatusTransition(order.deliveryType, order.status, 'delivered')
    assertPickupVerified(order)
    assertOtpReadyForDelivery(order)
    const evidence = await countPodEvidence(order.id, order.lastDeliveryRetryAt)
    assertProofReadyForDelivery(order.id, evidence.total, {
      photo: evidence.photo,
      signature: evidence.signature,
      gpsVerified: evidence.gpsVerified,
    })

    const { mode } = verifyOrderPaymentForDelivery(order, body.collectedAmount)
    const isCod = mode === 'cod'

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
        const currency = await getActiveCurrencyConfig()
        throw new HttpError(
          400,
          `Collected amount must equal the COD total (${formatAppMoney(expected, currency.code)})`,
        )
      }

      const collectedAmount = body.collectedAmount
      const locked = await withCodRiderLock(rider.id, async (tx) => {
        const result = await tx.order.updateMany({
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
          codCollectedAmount: dec(collectedAmount),
          codCollectedAt: now,
          codCollectionNote: body.note ?? '',
        },
        })
        if (result.count === 1) {
          await closeParcel(tx, order.id, 'delivered', rider.id)
          await refreshCodSettlementSnapshot(tx, rider.id, order.storeId, now)
          await postRiderDeliveryEarningForOrder(order.id, tx)
        }
        return result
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
      const currency = await getActiveCurrencyConfig()
      await prisma.orderActivity.create({
        data: {
          orderId: order.id,
          label: 'COD collected',
          detail: `${formatAppMoney(body.collectedAmount, currency.code)}${body.note ? ` — ${body.note}` : ''}`,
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
      const locked = await prisma.$transaction(async (tx) => {
        const result = await tx.order.updateMany({
          where: { id: order.id, status: order.status, riderId: rider.id },
          data: { status: 'delivered', deliveredAt: now },
        })
        if (result.count === 1) {
          await closeParcel(tx, order.id, 'delivered', rider.id)
          await postRiderDeliveryEarningForOrder(order.id, tx)
        }
        return result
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

/** Rider arrived at customer door — issues email OTP (idempotent if still valid). */
riderRouter.post('/orders/:number/arrive', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    if (order.status === 'delivered' || order.status === 'cancelled' || order.status === 'collected') {
      throw new HttpError(400, 'This order is already closed', 'ORDER_CLOSED')
    }
    const result = await markRiderArrivedAndIssueOtp({
      orderId: order.id,
      orderNumber: order.number,
      customerId: order.customerId,
      status: order.status,
    })
    await prisma.orderActivity.create({
      data: {
        orderId: order.id,
        label: result.reused ? 'Rider arrived (OTP already active)' : 'Rider arrived — delivery OTP emailed',
        detail: result.reused
          ? 'Existing email OTP reused'
          : `Email channel · ${result.customerEmailMasked || 'customer'}`,
        actor: rider.name,
      },
    })
    const refreshed = await loadRiderOrder(order.number, rider.id)
    res.json({ ...result, order: mapOrderDetail(refreshed) })
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/orders/:number/otp/status', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    res.json(getDeliveryOtpPublicStatus(order))
  } catch (error) {
    next(error)
  }
})

riderRouter.post('/orders/:number/otp/request', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        resend: z.boolean().optional(),
      })
      .parse(req.body ?? {})
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    if (order.status === 'delivered' || order.status === 'cancelled' || order.status === 'collected') {
      throw new HttpError(400, 'This order is already closed', 'ORDER_CLOSED')
    }
    const result = await issueDeliveryOtp({
      orderId: order.id,
      orderNumber: order.number,
      customerId: order.customerId,
      status: order.status,
      mode: body.resend ? 'resend' : 'request',
    })
    await prisma.orderActivity.create({
      data: {
        orderId: order.id,
        label: body.resend ? 'Delivery OTP resent by email' : 'Delivery OTP sent by email',
        detail: result.customerEmailMasked || 'Customer email channel',
        actor: rider.name,
      },
    })
    // Never return the OTP code to the rider.
    res.json(result)
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Invalid OTP request') : error)
  }
})

riderRouter.post('/orders/:number/otp/resend', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const order = await loadRiderOrder(String(req.params.number), rider.id)
    const result = await issueDeliveryOtp({
      orderId: order.id,
      orderNumber: order.number,
      customerId: order.customerId,
      status: order.status,
      mode: 'resend',
    })
    await prisma.orderActivity.create({
      data: {
        orderId: order.id,
        label: 'Delivery OTP resent by email',
        detail: result.customerEmailMasked || 'Customer email channel',
        actor: rider.name,
      },
    })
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
      if (order.status !== 'out_for_delivery' && order.status !== 'preparing') {
        throw new HttpError(400, 'Proof can only be uploaded for an active delivery')
      }
      if (!req.file) throw new HttpError(400, 'Attach a delivery photo')
      const kindRaw = String(req.body?.kind || 'photo')
      const qaSigFailFile = path.join(process.cwd(), '.qa-fail-next-signature-upload')
      const qaSigFailEnv = process.env.QA_FAIL_NEXT_SIGNATURE_UPLOAD === '1'
      if (kindRaw === 'signature' && (qaSigFailEnv || fs.existsSync(qaSigFailFile))) {
        if (qaSigFailEnv) process.env.QA_FAIL_NEXT_SIGNATURE_UPLOAD = '0'
        if (fs.existsSync(qaSigFailFile)) fs.unlinkSync(qaSigFailFile)
        throw new HttpError(503, 'Simulated upload failure (local QA)')
      }
      const kind = (['photo', 'signature', 'failed_evidence', 'pickup_damage'].includes(kindRaw)
        ? kindRaw
        : 'photo') as ProofKind
      const lat = req.body?.lat != null && req.body.lat !== '' ? Number(req.body.lat) : null
      const lng = req.body?.lng != null && req.body.lng !== '' ? Number(req.body.lng) : null
      const proof = await saveDeliveryProof({
        orderId: order.id,
        riderId: rider.id,
        buffer: req.file.buffer,
        mimeType: req.file.mimetype,
        originalName: req.file.originalname,
        kind,
        lat,
        lng,
        note: typeof req.body?.note === 'string' ? req.body.note : '',
        addressJson: order.addressJson,
      })
      if (kind !== 'pickup_damage' && proof.gpsVerified && lat != null && lng != null) {
        await prisma.order.update({
          where: { id: order.id },
          data: {
            podLat: lat,
            podLng: lng,
            podGpsVerified: true,
            podGpsDistanceM: proof.gpsDistanceM ?? undefined,
          },
        })
      }
      await prisma.orderActivity.create({
        data: {
          orderId: order.id,
          label:
            kind === 'signature'
              ? 'Customer signature captured'
              : kind === 'failed_evidence'
                ? 'Failed delivery evidence uploaded'
                : 'Proof of delivery uploaded',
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

/** Mark delivery failed with required evidence — does not mark delivered. */
riderRouter.post('/orders/:number/fail-delivery', (req, res, next) => {
  proofUpload.single('photo')(req, res, async (uploadError) => {
    try {
      if (uploadError) throw uploadError
      const rider = await resolveRider(req)
      const bodyReason = String(req.body?.reason || '')
      if (!(EXCEPTION_REASONS as readonly string[]).includes(bodyReason)) {
        throw new HttpError(400, 'Choose a valid failed-delivery reason')
      }
      const order = await loadRiderOrder(String(req.params.number), rider.id)
      assertStatusTransition(order.deliveryType, order.status, 'delivery_failed')
      if (!req.file) throw new HttpError(400, 'Attach failed-delivery evidence photo')

      const lat = req.body?.lat != null && req.body.lat !== '' ? Number(req.body.lat) : null
      const lng = req.body?.lng != null && req.body.lng !== '' ? Number(req.body.lng) : null
      const note = typeof req.body?.note === 'string' ? req.body.note.trim() : ''

      const proof = await saveDeliveryProof({
        orderId: order.id,
        riderId: rider.id,
        buffer: req.file.buffer,
        mimeType: req.file.mimetype,
        kind: 'failed_evidence',
        lat,
        lng,
        note: note || bodyReason,
        addressJson: order.addressJson,
      })

      const now = new Date()
      const locked = await prisma.order.updateMany({
        where: {
          id: order.id,
          riderId: rider.id,
          status: { in: ['preparing', 'out_for_delivery'] },
          deliveryFailedAt: null,
        },
        data: {
          status: 'delivery_failed',
          deliveryFailedAt: now,
          deliveryFailReason: note ? `${bodyReason}: ${note}` : bodyReason,
        },
      })
      if (locked.count !== 1) {
        throw new HttpError(409, 'This order was updated elsewhere. Refresh and try again.', 'STATUS_CONFLICT')
      }

      await prisma.orderActivity.create({
        data: {
          orderId: order.id,
          label: 'Delivery failed',
          detail: `[rider:${rider.id}] ${bodyReason}${note ? `: ${note}` : ''} · evidence ${proof.id}`,
          actor: rider.name,
        },
      })
      await notifyCustomer({
        customerId: order.customerId,
        type: 'order',
        title: 'Delivery unsuccessful',
        body: `${order.number}: delivery could not be completed. The pharmacy will follow up.`,
        data: { orderNumber: order.number, status: 'delivery_failed', kind: 'delivery_failed' },
      }).catch(() => undefined)

      const refreshed = await loadRiderOrder(order.number, rider.id)
      res.json({ ok: true, proof, order: mapOrderDetail(refreshed) })
    } catch (error) {
      next(error)
    }
  })
})

/** Rider initiates returning a failed-delivery package back to the assigned pharmacy. */
riderRouter.post('/orders/:number/return-initiate', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        note: z.string().trim().max(500).optional(),
      })
      .parse(req.body ?? {})

    const order = await loadRiderOrder(String(req.params.number), rider.id)
    if (order.status !== 'delivery_failed') {
      throw new HttpError(400, 'Only failed deliveries can be returned to the pharmacy')
    }
    if (order.deliveryReturnedAt || order.deliveryReturnInitiatedAt) {
      throw new HttpError(
        409,
        'Return to pharmacy was already initiated for this order',
        'RETURN_ALREADY_INITIATED',
      )
    }

    const now = new Date()
    const note = body.note?.trim() || ''
    const locked = await prisma.order.updateMany({
      where: {
        id: order.id,
        riderId: rider.id,
        storeId: order.storeId,
        status: 'delivery_failed',
        deliveryReturnInitiatedAt: null,
        deliveryReturnedAt: null,
      },
      data: {
        deliveryReturnInitiatedAt: now,
        deliveryReturnInitiatedByRiderId: rider.id,
        deliveryReturnNote: note,
      },
    })
    if (locked.count !== 1) {
      throw new HttpError(
        409,
        'Return to pharmacy was already initiated or order status changed',
        'RETURN_ALREADY_INITIATED',
      )
    }

    await prisma.orderActivity.create({
      data: {
        orderId: order.id,
        label: 'Return initiated',
        detail: `[rider:${rider.id}] ${note || 'Rider initiated return to pharmacy'}`,
        actor: rider.name,
      },
    })

    await prisma.notice
      .create({
        data: {
          title: `Return initiated · ${order.number}`,
          body: `${rider.name} initiated return to pharmacy${note ? `: ${note}` : ''}`,
          at: 'Just now',
          page: 'riders',
        },
      })
      .catch(() => undefined)

    const refreshed = await loadRiderOrder(order.number, rider.id)
    res.json({ ok: true, order: mapOrderDetail(refreshed) })
  } catch (error) {
    next(error)
  }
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
    const body = z
      .object({
        orderNumbers: z.array(z.string().trim().min(1)).min(1).max(50),
        note: z.string().trim().max(300).optional(),
      })
      .parse(req.body)
    const submission = await createCodCashSubmission({
      riderId: rider.id,
      orderNumbers: body.orderNumbers,
      note: body.note,
    })
    res.status(201).json({ submission })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Select collected COD orders to submit') : error)
  }
})

riderRouter.get('/cod/settlement/preview', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const storeId = await resolveRiderCodStore(rider.id, rider.storeId, typeof req.query.storeId === 'string' ? req.query.storeId : undefined)
    const date = typeof req.query.date === 'string' ? req.query.date.trim() : undefined
    res.json({ preview: await getRiderDailySettlementPreview(rider.id, storeId, date) })
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/cod/settlements', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json({ settlements: await listRiderDailySettlements(rider.id) })
  } catch (error) {
    next(error)
  }
})

riderRouter.post('/cod/settlements', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        storeId: z.string().trim().min(1).max(100).optional(),
        note: z.string().trim().max(300).optional(),
      })
      .parse(req.body ?? {})
    const settlement = await createRiderDailySettlement({
      riderId: rider.id,
      storeId: await resolveRiderCodStore(rider.id, rider.storeId, body.storeId),
      dateStr: body.date,
      note: body.note,
    })
    await prisma.notice
      .create({
        data: {
          title: `Daily COD settlement · ${settlement.reference}`,
          body: `${rider.name} closed ${settlement.settlementDate}: collected ${settlement.collectedCod}, submitted ${settlement.submittedCash}, remaining ${settlement.remainingCash}.`,
          at: 'Just now',
          page: 'riders',
        },
      })
      .catch(() => undefined)
    res.status(201).json({ settlement })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Invalid daily settlement request') : error)
  }
})

riderRouter.get('/cod/discrepancies', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json({ discrepancies: await listRiderDiscrepancies(rider.id) })
  } catch (error) {
    next(error)
  }
})

riderRouter.post('/cod/discrepancies', (req, res, next) => {
  const handle = async () => {
    try {
      const rider = await resolveRider(req)
      const body = z
        .object({
          category: z.enum([
            'short_cash',
            'excess_cash',
            'missing_collection',
            'incorrect_amount',
            'duplicate_tx',
          ]),
          storeId: z.string().trim().min(1).max(100).optional(),
          explanation: z.string().trim().min(5, 'Enter an explanation (at least 5 characters)').max(1000),
          orderNumber: z.string().trim().max(80).optional(),
          submissionId: z.string().trim().max(80).optional(),
          expectedAmount: z.coerce.number().finite().nonnegative().optional(),
          actualAmount: z.coerce.number().finite().nonnegative().optional(),
        })
        .parse(req.body ?? {})

      const discrepancy = await createRiderDiscrepancy({
        riderId: rider.id,
        storeId: await resolveRiderCodStore(rider.id, rider.storeId, body.storeId),
        category: body.category,
        explanation: body.explanation,
        orderNumber: body.orderNumber,
        submissionId: body.submissionId,
        expectedAmount: body.expectedAmount ?? null,
        actualAmount: body.actualAmount ?? null,
        evidence: req.file ? { buffer: req.file.buffer, mimeType: req.file.mimetype } : null,
      })
      res.status(201).json({ discrepancy })
    } catch (error) {
      next(
        error instanceof z.ZodError
          ? new HttpError(400, error.issues[0]?.message || 'Check discrepancy details')
          : error,
      )
    }
  }
  if (req.is('multipart/form-data')) {
    proofUpload.single('evidence')(req, res, (err) => {
      if (err) {
        next(err)
        return
      }
      void handle()
    })
  } else {
    void handle()
  }
})

riderRouter.get('/cod/discrepancies/:id/evidence', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const row = await prisma.codDiscrepancyReport.findFirst({
      where: { id: String(req.params.id), riderId: rider.id },
      select: { evidenceStorageKey: true, evidenceMimeType: true },
    })
    if (!row || !row.evidenceStorageKey) throw new HttpError(404, 'Discrepancy evidence not found')
    const fullPath = await resolveDiscrepancyEvidenceFile(row.evidenceStorageKey)
    res.setHeader('Cache-Control', 'private, no-store')
    res.type(row.evidenceMimeType || 'image/jpeg')
    res.sendFile(fullPath)
  } catch (error) {
    next(error)
  }
})

riderRouter.get('/notifications', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    // Ownership-scoped inbox: never return other riders' order rows (incl. recycled RX numbers).
    const scoped = await listScopedRiderNotifications(rider.id, 50)
    res.json(scoped)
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
    const existing = await prisma.riderDeviceToken.findUnique({ where: { token: body.token } })
    if (existing && existing.riderId !== rider.id) {
      throw new HttpError(409, 'This device token is already registered to another rider', 'PUSH_TOKEN_OWNED')
    }
    const saved = existing
      ? await prisma.riderDeviceToken.update({
          where: { token: body.token },
          data: { platform },
        })
      : await prisma.riderDeviceToken.create({
          data: {
            riderId: rider.id,
            token: body.token,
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
