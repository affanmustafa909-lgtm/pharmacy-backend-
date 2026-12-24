import type { OrderStatus } from '@prisma/client'
import { HttpError } from '../lib/http.js'

const PICKUP_FLOW: OrderStatus[] = ['placed', 'preparing', 'ready_for_pickup', 'collected']
const DELIVERY_FLOW: OrderStatus[] = ['placed', 'preparing', 'out_for_delivery', 'delivered']

export function allowedStatusesForDelivery(deliveryType: string): OrderStatus[] {
  return deliveryType === 'pickup'
    ? [...PICKUP_FLOW, 'cancelled']
    : [...DELIVERY_FLOW, 'delivery_failed', 'returned_to_pharmacy', 'cancelled']
}

export function assertStatusTransition(deliveryType: string, from: OrderStatus, to: OrderStatus) {
  if (from === to) return
  if (to === 'cancelled') {
    if (
      from === 'delivered' ||
      from === 'collected' ||
      from === 'cancelled' ||
      from === 'delivery_failed' ||
      from === 'returned_to_pharmacy'
    ) {
      throw new HttpError(400, 'This order cannot be cancelled')
    }
    return
  }
  if (to === 'returned_to_pharmacy') {
    throw new HttpError(400, 'Use the pharmacy return confirmation workflow for returned orders')
  }
  if (to === 'delivery_failed') {
    if (deliveryType === 'pickup') {
      throw new HttpError(400, 'Delivery failed is not valid for pickup orders')
    }
    if (from !== 'out_for_delivery' && from !== 'preparing') {
      throw new HttpError(400, 'Only active deliveries can be marked as failed')
    }
    return
  }
  const flow = deliveryType === 'pickup' ? PICKUP_FLOW : DELIVERY_FLOW
  if (!flow.includes(to)) {
    throw new HttpError(400, `Status ${to.replaceAll('_', ' ')} is not valid for ${deliveryType} orders`)
  }
  if (from === 'cancelled' || from === 'delivery_failed') {
    throw new HttpError(400, 'Closed orders cannot change status')
  }
  const fromIndex = flow.indexOf(from)
  const toIndex = flow.indexOf(to)
  if (fromIndex < 0 || toIndex < 0 || toIndex < fromIndex) {
    throw new HttpError(400, `Cannot move from ${from.replaceAll('_', ' ')} to ${to.replaceAll('_', ' ')}`)
  }
  if (toIndex > fromIndex + 1) {
    throw new HttpError(400, 'Skip status steps are not allowed')
  }
}
