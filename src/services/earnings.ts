import { prisma } from '../lib/prisma.js'
import { getOpsConfig } from './opsConfig.js'

function businessDate(date: Date) {
  // Pakistan Standard Time (UTC+5) day key, so a daily settlement matches the local day
  return new Date(date.getTime() + 5 * 3_600_000).toISOString().slice(0, 10)
}

/**
 * Records the rider's earning for a delivered order (once per order).
 * Commission = share % of the delivery fee + an optional flat bonus per delivery.
 */
export async function recordRiderEarning(orderNumber: string) {
  const order = await prisma.order.findUnique({ where: { number: orderNumber } })
  if (!order || !order.riderId || order.status !== 'delivered') return null
  const existing = await prisma.riderEarning.findUnique({ where: { orderNumber } })
  if (existing) return existing

  const config = await getOpsConfig()
  const fee = Number(order.deliveryCharge)
  const commission =
    Math.round((fee * (config.riderSharePercent / 100) + config.riderFlatBonus) * 100) / 100

  return prisma.riderEarning.create({
    data: {
      orderNumber,
      riderId: order.riderId,
      storeId: order.storeId,
      deliveryFee: fee,
      commission,
      settleDate: businessDate(order.deliveredAt ?? new Date()),
    },
  })
}
