
import { Router } from 'express'
import type { Request, Response, NextFunction } from 'express'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { money } from '../services/money.js'
import { accessibleStoreIds } from '../services/permissions.js'

export const adminOrderRouter = Router()

adminOrderRouter.use(requireAuth, requireRole('ADMIN', 'STAFF'))

adminOrderRouter.get('/', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const allowed = await accessibleStoreIds(req.user!)
    const orders = await prisma.order.findMany({
      where: allowed ? { storeId: { in: allowed } } : undefined,
      include: {
        customer: {
          select: {
            name: true,
            email: true,
            phone: true,
          },
        },
        store: true,
        rider: true,
        items: true,
        charges: true,
        activities: { orderBy: { createdAt: 'asc' } },
      },
      orderBy: {
        createdAt: 'desc',
      },
      take: 100,
    })

    res.json({
      orders: orders.map((order) => ({
        id: order.id,
        number: order.number,
        customer: order.customer,
        storeName: order.store.name,
        riderId: order.riderId,
        riderName: order.rider?.name ?? null,
        status: order.status,
        paymentStatus: order.paymentStatus,
        deliveryType: order.deliveryType,
        paymentLabel: order.paymentLabel,
        addressLine: order.addressLine,
        total: money(order.total),
        codExpectedAmount:
          order.codExpectedAmount != null ? money(order.codExpectedAmount) : null,
        codCollectedAmount:
          order.codCollectedAmount != null ? money(order.codCollectedAmount) : null,
        codCollectedAt: order.codCollectedAt?.toISOString() ?? null,
        codCollectionNote: order.codCollectionNote || '',
        itemCount: order.items.reduce(
          (sum, item) => sum + item.quantity,
          0,
        ),
        items: order.items,
        activities: order.activities.map((activity) => ({
          id: activity.id,
          label: activity.label,
          detail: activity.detail,
          actor: activity.actor,
          createdAt: activity.createdAt.toISOString(),
        })),
        createdAt: order.createdAt.toISOString(),
      })),
    })
  } catch (error) {
    next(error)
  }
})
