import { createHash } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { riderOrderDetailInclude } from './riders.js'

export function normalizePickupCode(raw: string) {
  return raw.trim().toUpperCase().replace(/[\s_-]+/g, '')
}

export type PickupMatchKind = 'order_number' | 'sku' | 'barcode' | 'product_id'

export function matchPickupCodeAgainstOrder(
  code: string,
  order: {
    number: string
    items: Array<{
      productId: string | null
      sku: string
      product?: { barcode?: string | null } | null
    }>
  },
): { ok: true; matched: PickupMatchKind } | { ok: false; reason: string } {
  const normalized = normalizePickupCode(code)
  if (!normalized) {
    return { ok: false, reason: 'Enter or scan the order number or medicine barcode/SKU' }
  }

  const orderNorm = normalizePickupCode(order.number)
  if (
    normalized === orderNorm ||
    normalized.endsWith(orderNorm) ||
    orderNorm.endsWith(normalized)
  ) {
    return { ok: true, matched: 'order_number' }
  }

  for (const item of order.items) {
    const sku = normalizePickupCode(item.sku || '')
    if (sku && (normalized === sku || normalized.includes(sku) || sku.includes(normalized))) {
      return { ok: true, matched: 'sku' }
    }
    const barcode = normalizePickupCode(item.product?.barcode || '')
    if (barcode && normalized === barcode) {
      return { ok: true, matched: 'barcode' }
    }
    const productId = normalizePickupCode(item.productId || '')
    if (productId && normalized === productId) {
      return { ok: true, matched: 'product_id' }
    }
  }

  return {
    ok: false,
    reason: 'Code does not match this assigned order number or its medicine barcodes/SKUs',
  }
}

function codeFingerprint(normalized: string) {
  return createHash('sha256').update(normalized).digest('hex').slice(0, 32)
}

/**
 * Assigned-rider-only pharmacy handover verification.
 * Idempotent for the same code; rejects a different code after success (anti-replay swap).
 */
export async function verifyRiderPickupCode(input: {
  riderId: string
  riderName: string
  riderStoreId: string
  orderNumber: string
  code: string
}) {
  const order = await prisma.order.findFirst({
    where: { number: input.orderNumber, riderId: input.riderId },
    include: riderOrderDetailInclude,
  })
  if (!order) throw new HttpError(404, 'Order not found for this rider', 'ORDER_NOT_FOUND')
  if (order.storeId !== input.riderStoreId) {
    throw new HttpError(403, 'This order belongs to a different pharmacy', 'WRONG_STORE')
  }
  if (['delivered', 'cancelled', 'collected'].includes(order.status)) {
    throw new HttpError(409, 'This order can no longer accept pickup verification', 'ORDER_CLOSED')
  }
  if (order.status !== 'preparing' && order.status !== 'out_for_delivery') {
    throw new HttpError(
      409,
      'Confirm the order before verifying pharmacy pickup',
      'NOT_READY_FOR_PICKUP_VERIFY',
    )
  }

  const normalized = normalizePickupCode(input.code)
  const fingerprint = codeFingerprint(normalized)
  const match = matchPickupCodeAgainstOrder(input.code, order)

  if (order.pickupVerifiedAt) {
    // After success, a different/unrelated code is treated as replay abuse (409),
    // while the same authorized code remains idempotent.
    if (!match.ok || (order.pickupVerifiedCodeNorm && order.pickupVerifiedCodeNorm !== fingerprint)) {
      throw new HttpError(
        409,
        'Pickup already verified with a different code for this order',
        'PICKUP_VERIFY_REPLAY',
      )
    }
    return {
      alreadyVerified: true as const,
      matched: match.matched,
      verifiedAt: order.pickupVerifiedAt.toISOString(),
      order,
    }
  }

  if (!match.ok) {
    throw new HttpError(400, match.reason, 'PICKUP_CODE_MISMATCH')
  }

  const updated = await prisma.order.updateMany({
    where: {
      id: order.id,
      riderId: input.riderId,
      pickupVerifiedAt: null,
      status: { in: ['preparing', 'out_for_delivery'] },
    },
    data: {
      pickupVerifiedAt: new Date(),
      pickupVerifiedCodeNorm: fingerprint,
      pickupVerifiedByRiderId: input.riderId,
    },
  })
  if (updated.count !== 1) {
    const refreshed = await prisma.order.findUniqueOrThrow({
      where: { id: order.id },
      include: riderOrderDetailInclude,
    })
    if (refreshed.pickupVerifiedAt) {
      if (
        refreshed.pickupVerifiedCodeNorm &&
        refreshed.pickupVerifiedCodeNorm !== fingerprint
      ) {
        throw new HttpError(
          409,
          'Pickup already verified with a different code for this order',
          'PICKUP_VERIFY_REPLAY',
        )
      }
      return {
        alreadyVerified: true as const,
        matched: match.matched,
        verifiedAt: refreshed.pickupVerifiedAt.toISOString(),
        order: refreshed,
      }
    }
    throw new HttpError(409, 'Could not record pickup verification. Refresh and retry.', 'VERIFY_CONFLICT')
  }

  await prisma.orderActivity.create({
    data: {
      orderId: order.id,
      label: 'Pickup barcode verified',
      detail: `${match.matched} · ${input.riderName}`,
      actor: input.riderName,
    },
  })

  const refreshed = await prisma.order.findUniqueOrThrow({
    where: { id: order.id },
    include: riderOrderDetailInclude,
  })

  return {
    alreadyVerified: false as const,
    matched: match.matched,
    verifiedAt: refreshed.pickupVerifiedAt!.toISOString(),
    order: refreshed,
  }
}

export function assertPickupVerified(order: {
  pickupVerifiedAt?: Date | null
  status: string
}) {
  if (order.status === 'preparing' && !order.pickupVerifiedAt) {
    throw new HttpError(
      409,
      'Verify the order barcode/SKU at the pharmacy before marking pickup',
      'PICKUP_VERIFY_REQUIRED',
    )
  }
}

/** Extract destination coords from order.addressJson when present — never invent. */
export function destinationCoordsFromAddressJson(addressJson: Prisma.JsonValue | null | undefined) {
  if (!addressJson || typeof addressJson !== 'object' || Array.isArray(addressJson)) {
    return { latitude: null as number | null, longitude: null as number | null }
  }
  const record = addressJson as Record<string, unknown>
  const latRaw = record.lat ?? record.latitude
  const lngRaw = record.lng ?? record.longitude
  const latitude = typeof latRaw === 'number' && Number.isFinite(latRaw) ? latRaw : null
  const longitude = typeof lngRaw === 'number' && Number.isFinite(lngRaw) ? lngRaw : null
  if (latitude == null || longitude == null) {
    return { latitude: null, longitude: null }
  }
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    return { latitude: null, longitude: null }
  }
  return { latitude, longitude }
}
