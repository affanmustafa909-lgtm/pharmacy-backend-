import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { getFcmStatus } from '../services/fcm.js'
import { customerPushStatusNote } from '../services/notifications.js'

export const notificationRouter = Router()
notificationRouter.use(requireAuth, requireRole('CUSTOMER'))

notificationRouter.get('/mine', async (req, res) => {
  const items = await prisma.customerNotification.findMany({
    where: { customerId: req.user!.id },
    orderBy: { createdAt: 'desc' },
    take: 80,
  })
  const unreadCount = await prisma.customerNotification.count({
    where: { customerId: req.user!.id, read: false },
  })
  res.json({
    unreadCount,
    notifications: items.map((item) => ({
      id: item.id,
      type: item.type,
      title: item.title,
      body: item.body,
      data: item.data,
      read: item.read,
      createdAt: item.createdAt.toISOString(),
    })),
  })
})

notificationRouter.post('/read', async (req, res, next) => {
  try {
    const body = z
      .object({
        ids: z.array(z.string()).optional(),
        all: z.boolean().optional(),
      })
      .parse(req.body)
    if (body.all) {
      await prisma.customerNotification.updateMany({
        where: { customerId: req.user!.id, read: false },
        data: { read: true },
      })
    } else if (body.ids?.length) {
      await prisma.customerNotification.updateMany({
        where: { customerId: req.user!.id, id: { in: body.ids } },
        data: { read: true },
      })
    } else {
      throw new HttpError(400, 'Choose notifications to mark as read')
    }
    res.json({ ok: true })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Check the request') : error)
  }
})

const defaultPrefs = {
  scannerAssistance: true,
  scannerReports: true,
  scannerReviews: true,
  prescriptions: true,
}

notificationRouter.get('/preferences', async (req, res, next) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { notificationPrefs: true, preferredLanguage: true },
    })
    const stored =
      user?.notificationPrefs && typeof user.notificationPrefs === 'object' && !Array.isArray(user.notificationPrefs)
        ? (user.notificationPrefs as Record<string, unknown>)
        : {}
    res.json({
      preferredLanguage: user?.preferredLanguage || 'en',
      preferences: {
        ...defaultPrefs,
        ...Object.fromEntries(
          Object.entries(stored).filter(([, value]) => typeof value === 'boolean'),
        ),
      },
      push: {
        customerFcmConfigured: getFcmStatus().configured,
        note: customerPushStatusNote(),
      },
    })
  } catch (error) {
    next(error)
  }
})

/** Register / refresh an FCM device token for this authenticated customer. */
notificationRouter.post('/push-token', async (req, res, next) => {
  try {
    const body = z
      .object({
        token: z.string().trim().min(20).max(4096),
        platform: z.enum(['android', 'ios']).default('android'),
      })
      .parse(req.body)

    const existing = await prisma.customerDeviceToken.findUnique({ where: { token: body.token } })
    const row = existing
      ? await prisma.customerDeviceToken.update({
          where: { token: body.token },
          data: { customerId: req.user!.id, platform: body.platform },
        })
      : await prisma.customerDeviceToken.create({
          data: {
            customerId: req.user!.id,
            token: body.token,
            platform: body.platform,
          },
        })

    res.json({
      ok: true,
      id: row.id,
      platform: row.platform,
      fcm: getFcmStatus(),
    })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Provide a valid FCM device token') : error)
  }
})

notificationRouter.delete('/push-token', async (req, res, next) => {
  try {
    const body = z
      .object({
        token: z.string().trim().min(20).max(4096).optional(),
      })
      .parse(req.body ?? {})

    if (body.token) {
      await prisma.customerDeviceToken.deleteMany({
        where: { customerId: req.user!.id, token: body.token },
      })
    } else {
      await prisma.customerDeviceToken.deleteMany({ where: { customerId: req.user!.id } })
    }
    res.json({ ok: true })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Check the request') : error)
  }
})

notificationRouter.patch('/preferences', async (req, res, next) => {
  try {
    const body = z
      .object({
        preferredLanguage: z.enum(['en', 'ur']).optional(),
        preferences: z
          .object({
            scannerAssistance: z.boolean().optional(),
            scannerReports: z.boolean().optional(),
            scannerReviews: z.boolean().optional(),
            prescriptions: z.boolean().optional(),
          })
          .optional(),
      })
      .parse(req.body)

    const current = await prisma.user.findUnique({
      where: { id: req.user!.id },
      select: { notificationPrefs: true },
    })
    const existing =
      current?.notificationPrefs &&
      typeof current.notificationPrefs === 'object' &&
      !Array.isArray(current.notificationPrefs)
        ? (current.notificationPrefs as Record<string, unknown>)
        : {}
    const nextPrefs = {
      ...defaultPrefs,
      ...existing,
      ...(body.preferences || {}),
    }
    const user = await prisma.user.update({
      where: { id: req.user!.id },
      data: {
        ...(body.preferredLanguage ? { preferredLanguage: body.preferredLanguage } : {}),
        notificationPrefs: nextPrefs,
      },
      select: { preferredLanguage: true, notificationPrefs: true },
    })
    res.json({
      preferredLanguage: user.preferredLanguage,
      preferences: user.notificationPrefs,
    })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Check preferences') : error)
  }
})
