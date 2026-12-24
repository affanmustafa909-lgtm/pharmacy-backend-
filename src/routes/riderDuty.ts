import { Router, type Request } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { prisma } from '../lib/prisma.js'
import { destinationCoordsFromAddressJson } from '../services/pickupVerify.js'
import { optimizeDeliveryRoute } from '../services/routeOptimize.js'
import { planMarketplaceRoute } from '../services/marketplaceRoute.js'
import {
  endDutyBreak,
  endDutyShift,
  getRiderDailyHours,
  getRiderDutyStatus,
  listRiderDutyHistory,
  startDutyBreak,
  startDutyShift,
} from '../services/riderDutyShifts.js'
import { requireRiderForUser } from '../services/riders.js'

export const riderDutyRouter = Router()
riderDutyRouter.use(requireAuth, requireRole('RIDER'))

async function resolveRider(req: Request) {
  return requireRiderForUser(req.user!.id)
}

riderDutyRouter.get('/shift', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json(await getRiderDutyStatus(rider.id))
  } catch (error) {
    next(error)
  }
})

riderDutyRouter.get('/shift/history', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const take = Number(req.query.take || 30)
    res.json({ shifts: await listRiderDutyHistory(rider.id, take) })
  } catch (error) {
    next(error)
  }
})

/** Daily working-hours rollup (Asia/Karachi) for the authenticated rider only. */
riderDutyRouter.get('/shift/hours', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const date = req.query.date ? String(req.query.date) : undefined
    const from = req.query.from ? String(req.query.from) : undefined
    const to = req.query.to ? String(req.query.to) : undefined
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      throw new HttpError(400, 'date must be YYYY-MM-DD')
    }
    if (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) {
      throw new HttpError(400, 'from must be YYYY-MM-DD')
    }
    if (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      throw new HttpError(400, 'to must be YYYY-MM-DD')
    }
    res.json(
      await getRiderDailyHours({
        riderId: rider.id,
        date,
        from,
        to,
      }),
    )
  } catch (error) {
    next(error)
  }
})

riderDutyRouter.post('/shift/start', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    if (!rider.storeId) throw new HttpError(403, 'No pharmacy assigned')
    const body = z
      .object({ scheduleId: z.string().trim().min(1).optional() })
      .parse(req.body ?? {})
    const shift = await startDutyShift({
      riderId: rider.id,
      storeId: rider.storeId,
      scheduleId: body.scheduleId,
    })
    res.status(201).json({ shift })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Invalid schedule') : error)
  }
})

riderDutyRouter.post('/shift/break/start', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json({ shift: await startDutyBreak(rider.id) })
  } catch (error) {
    next(error)
  }
})

riderDutyRouter.post('/shift/break/end', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json({ shift: await endDutyBreak(rider.id) })
  } catch (error) {
    next(error)
  }
})

riderDutyRouter.post('/shift/end', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    res.json({ shift: await endDutyShift(rider.id) })
  } catch (error) {
    next(error)
  }
})

/** Optimize stop sequence for the rider's currently assigned active deliveries. */
riderDutyRouter.post('/route/optimize', async (req, res, next) => {
  try {
    const rider = await resolveRider(req)
    const body = z
      .object({
        orderNumbers: z.array(z.string().trim().min(1)).min(1).max(20).optional(),
        originLat: z.number().finite().optional(),
        originLng: z.number().finite().optional(),
      })
      .parse(req.body ?? {})

    const orders = await prisma.order.findMany({
      where: {
        riderId: rider.id,
        status: { in: ['preparing', 'out_for_delivery'] },
        deliveryType: { not: 'pickup' },
        ...(body.orderNumbers?.length ? { number: { in: body.orderNumbers } } : {}),
      },
      include: { store: { select: { id: true, name: true, address: true, mapLat: true, mapLng: true } } },
    })
    if (!orders.length) throw new HttpError(400, 'No active delivery stops to optimize')

    const stops = []
    for (const order of orders) {
      const dest = destinationCoordsFromAddressJson(order.addressJson)
      if (dest.latitude == null || dest.longitude == null) {
        throw new HttpError(
          400,
          `Order ${order.number} has no delivery GPS coordinates — cannot invent a route stop`,
        )
      }
      stops.push({
        id: order.number,
        lat: dest.latitude,
        lng: dest.longitude,
        label: order.number,
      })
    }

    const store = orders[0]!.store
    const originLat = body.originLat ?? rider.lastLat ?? store.mapLat
    const originLng = body.originLng ?? rider.lastLng ?? store.mapLng
    if (originLat == null || originLng == null) {
      throw new HttpError(400, 'Rider or pharmacy GPS is required as the route origin')
    }

    const route = await optimizeDeliveryRoute({
      origin: { id: 'origin', lat: originLat, lng: originLng, label: 'Start' },
      stops,
    })
    const marketplacePlan = planMarketplaceRoute({ lat: originLat, lng: originLng }, orders.map((order) => {
      const dest = destinationCoordsFromAddressJson(order.addressJson)
      return {
        orderNumber: order.number, deliveryGroupId: order.checkoutGroupId, storeId: order.store.id, storeName: order.store.name,
        storeAddress: order.store.address,
        storePoint: order.store.mapLat == null || order.store.mapLng == null
          ? null : { lat: order.store.mapLat, lng: order.store.mapLng },
        destination: { lat: dest.latitude!, lng: dest.longitude! }, address: order.addressLine,
        needsPickup: order.status === 'preparing',
      }
    }))

    const byNumber = new Map(orders.map((o) => [o.number, o]))
    res.json({
      route: {
        ...route,
        marketplacePlan,
        stops: route.orderedStopIds.map((number, index) => {
          const order = byNumber.get(number)!
          const dest = destinationCoordsFromAddressJson(order.addressJson)
          return {
            sequence: index + 1,
            orderNumber: number,
            addressLine: order.addressLine,
            lat: dest.latitude!,
            lng: dest.longitude!,
            status: order.status,
          }
        }),
      },
    })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Invalid route request') : error)
  }
})
