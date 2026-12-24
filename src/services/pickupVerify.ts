import { createHash } from 'node:crypto'
import type { Prisma } from '@prisma/client'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { riderOrderDetailInclude } from './riders.js'

export function normalizePickupCode(raw: string) {
  return raw.trim().toUpperCase()
}

export type PickupMatchKind = 'order_number' | 'package_id' | 'sku' | 'barcode' | 'product_id'

export function expectedPackageCode(order: { number: string; pickupPackageCode?: string | null }) {
  const custom = (order.pickupPackageCode || '').trim()
  return custom || `PKG-${order.number}`
}

export type SubmittedItemQuantity = {
  sku?: string
  productId?: string | null
  actualQuantity: number
}

export function validatePickupQuantities(
  orderItems: Array<{ productId: string | null; sku: string; name?: string; quantity: number }>,
  submitted: SubmittedItemQuantity[],
):
  | { ok: true }
  | {
      ok: false
      reason: string
      missing: Array<{ sku: string; name: string; expected: number; actual: number }>
      extra: Array<{ sku: string; expected: number; actual: number }>
    } {
  const missing: Array<{ sku: string; name: string; expected: number; actual: number }> = []
  const extra: Array<{ sku: string; expected: number; actual: number }> = []

  const expected = new Map<string, { sku: string; name: string; quantity: number }>()
  const aliases = new Map<string, string>()
  for (const item of orderItems) {
    const key = normalizePickupCode(item.sku || item.productId || '')
    if (!key) continue
    const previous = expected.get(key)
    expected.set(key, { sku: item.sku || key, name: item.name || item.sku || 'Item', quantity: (previous?.quantity ?? 0) + item.quantity })
    if (item.productId) aliases.set(normalizePickupCode(item.productId), key)
  }
  const submittedMap = new Map<string, number>()
  for (const row of submitted) {
    const raw = normalizePickupCode(row.sku || row.productId || '')
    const key = aliases.get(raw) ?? raw
    if (!key) continue
    submittedMap.set(key, (submittedMap.get(key) ?? 0) + Math.trunc(row.actualQuantity))
  }

  const matchedKeys = new Set<string>()
  for (const [key, item] of expected) {
    const actual = submittedMap.get(key)
    matchedKeys.add(key)

    if (actual === undefined || actual < item.quantity) {
      missing.push({
        sku: item.sku,
        name: item.name || item.sku || 'Item',
        expected: item.quantity,
        actual: actual ?? 0,
      })
    } else if (actual > item.quantity) {
      extra.push({
        sku: item.sku,
        expected: item.quantity,
        actual,
      })
    }
  }

  for (const [key, actual] of submittedMap.entries()) {
    if (!matchedKeys.has(key) && actual > 0) {
      extra.push({ sku: key, expected: 0, actual })
    }
  }

  if (missing.length || extra.length) {
    const parts: string[] = []
    if (missing.length) {
      parts.push(
        `Missing/short: ${missing.map((m) => `${m.name} (${m.actual}/${m.expected})`).join(', ')}`,
      )
    }
    if (extra.length) {
      parts.push(`Extra: ${extra.map((e) => `${e.sku} (${e.actual}/${e.expected})`).join(', ')}`)
    }
    return { ok: false, reason: `Quantity mismatch — ${parts.join(' · ')}`, missing, extra }
  }

  return { ok: true }
}

export function matchPickupCodeAgainstOrder(
  code: string,
  order: {
    number: string
    pickupPackageCode?: string | null
    items: Array<{
      productId: string | null
      sku: string
      product?: { barcode?: string | null } | null
    }>
  },
): { ok: true; matched: PickupMatchKind } | { ok: false; reason: string } {
  const normalized = normalizePickupCode(code)
  if (!normalized) {
    return { ok: false, reason: 'Enter or scan the package ID, order number, or medicine barcode/SKU' }
  }

  const matches = new Map<string, PickupMatchKind>()
  if (normalized === normalizePickupCode(expectedPackageCode(order))) matches.set('package', 'package_id')
  if (normalized === normalizePickupCode(order.number)) matches.set('order', 'order_number')
  for (const item of order.items) {
    const key = `product:${item.productId || normalizePickupCode(item.sku)}`
    const sku = normalizePickupCode(item.sku || '')
    if (sku && normalized === sku) matches.set(key, 'sku')
    const barcode = normalizePickupCode(item.product?.barcode || '')
    if (barcode && normalized === barcode && !matches.has(key)) matches.set(key, 'barcode')
    const productId = normalizePickupCode(item.productId || '')
    if (productId && normalized === productId && !matches.has(key)) matches.set(key, 'product_id')
  }
  if (matches.size > 1) return { ok: false, reason: 'Code matches more than one identifier. Scan the package ID.' }
  if (matches.size === 1) return { ok: true, matched: [...matches.values()][0] }

  return {
    ok: false,
    reason: 'Code does not match this assigned order number or its medicine barcodes/SKUs',
  }
}

function codeFingerprint(normalized: string) {
  return createHash('sha256').update(normalized.replace(/[\s_-]+/g, '')).digest('hex').slice(0, 32)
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
  packageId?: string
  itemQuantities: SubmittedItemQuantity[]
  condition?: 'intact' | 'damaged'
}) {
  const order = await prisma.order.findFirst({
    where: { number: input.orderNumber, riderId: input.riderId },
    include: riderOrderDetailInclude,
  })
  if (!order) throw new HttpError(404, 'Order not found for this rider', 'ORDER_NOT_FOUND')
  if (['delivered', 'cancelled', 'collected', 'delivery_failed'].includes(order.status)) {
    throw new HttpError(409, 'This order can no longer accept pickup verification', 'ORDER_CLOSED')
  }
  if (order.pickupRejectedAt) {
    throw new HttpError(
      409,
      'This package was rejected at pickup and cannot enter delivery',
      'PICKUP_REJECTED',
    )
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

  const expectedPkg = expectedPackageCode(order)
  if (input.packageId !== undefined) {
    const pkgInputNorm = normalizePickupCode(input.packageId)
    const expectedPkgNorm = normalizePickupCode(expectedPkg)
    if (!pkgInputNorm || pkgInputNorm !== expectedPkgNorm) {
      throw new HttpError(
        400,
        `Package ID does not match expected package ${expectedPkg} for ${order.number}`,
        'PACKAGE_ID_MISMATCH',
      )
    }
  }

  if (!input.itemQuantities?.length || !order.items.length) {
    throw new HttpError(400, 'Confirm quantities for every order item', 'PICKUP_QUANTITY_REQUIRED')
  }
  const qtyCheck = validatePickupQuantities(order.items, input.itemQuantities)
  if (!qtyCheck.ok) throw new HttpError(400, qtyCheck.reason, 'PICKUP_QUANTITY_MISMATCH')
  const quantityVerified = true

  const nextCondition = input.condition ?? ((order.pickupPackageCondition as 'intact' | 'damaged' | '') || 'intact')
  if (input.condition === 'damaged') {
    const damageCount = await prisma.deliveryProof.count({
      where: { orderId: order.id, kind: 'pickup_damage' },
    })
    if (damageCount < 1) {
      throw new HttpError(
        400,
        'Upload damaged package photo evidence before confirming a damaged pickup',
        'PICKUP_DAMAGE_EVIDENCE_REQUIRED',
      )
    }
  }

  // An imported assignment has no confirmed custody. Require a new scan for
  // that parcel if its existing verification predates the import or rider.
  const parcel = await prisma.deliveryParcel.findUnique({
    where: { orderId: order.id },
    select: { state: true, createdAt: true },
  })
  const needsLegacyVerification = parcel?.state === 'assigned_unverified' && (
    !order.pickupVerifiedAt || order.pickupVerifiedAt < parcel.createdAt ||
    order.pickupVerifiedByRiderId !== input.riderId || !order.pickupQuantityVerified
  )

  if (order.pickupVerifiedAt && !needsLegacyVerification) {
    if (order.pickupVerifiedByRiderId !== input.riderId) {
      throw new HttpError(409, 'Pickup verification belongs to another rider', 'PICKUP_VERIFY_RIDER_MISMATCH')
    }
    // After success, a different/unrelated code is treated as replay abuse (409),
    // while the same authorized code remains idempotent.
    if (!match.ok || (order.pickupQuantityVerified && order.pickupVerifiedCodeNorm && order.pickupVerifiedCodeNorm !== fingerprint)) {
      throw new HttpError(
        409,
        'Pickup already verified with a different code for this order',
        'PICKUP_VERIFY_REPLAY',
      )
    }
    if (order.pickupQuantityVerified) {
      return {
        alreadyVerified: true as const,
        matched: match.matched,
        verifiedAt: order.pickupVerifiedAt.toISOString(),
        order,
      }
    }
  }

  if (!match.ok) {
    throw new HttpError(400, match.reason, 'PICKUP_CODE_MISMATCH')
  }

  const refreshed = await prisma.$transaction(async (tx) => {
    const updated = await tx.order.updateMany({
      where: {
        id: order.id,
        riderId: input.riderId,
        pickupVerifiedAt: order.pickupVerifiedAt,
        pickupVerifiedByRiderId: order.pickupVerifiedByRiderId,
        pickupQuantityVerified: Boolean(order.pickupQuantityVerified),
        pickupRejectedAt: null,
        status: { in: ['preparing', 'out_for_delivery'] },
      },
      data: {
        pickupVerifiedAt: new Date(),
        pickupVerifiedCodeNorm: fingerprint,
        pickupVerifiedByRiderId: input.riderId,
        pickupPackageCode: expectedPkg,
        pickupPackageCondition: nextCondition,
        pickupQuantityVerified: quantityVerified,
      },
    })
    if (updated.count !== 1) {
      const existing = await tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: riderOrderDetailInclude,
      })
      if (existing.pickupRejectedAt) {
        throw new HttpError(409, 'This package was rejected at pickup and cannot enter delivery', 'PICKUP_REJECTED')
      }
      if (existing.pickupVerifiedAt && existing.riderId === input.riderId &&
          existing.pickupVerifiedByRiderId === input.riderId && existing.pickupQuantityVerified &&
          (!needsLegacyVerification || (parcel && existing.pickupVerifiedAt >= parcel.createdAt))) {
        if (existing.pickupVerifiedCodeNorm && existing.pickupVerifiedCodeNorm !== fingerprint) {
          throw new HttpError(
            409,
            'Pickup already verified with a different code for this order',
            'PICKUP_VERIFY_REPLAY',
          )
        }
        return { existing, already: true as const }
      }
      throw new HttpError(409, 'Could not record pickup verification. Refresh and retry.', 'VERIFY_CONFLICT')
    }

    await tx.orderActivity.create({
      data: {
        orderId: order.id,
        label: 'Pickup barcode verified',
        detail: `${match.matched} · ${expectedPkg} · ${nextCondition}${quantityVerified ? ' · qty ok' : ''} · ${input.riderName}`,
        actor: input.riderName,
      },
    })

    const full = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      include: riderOrderDetailInclude,
    })
    return { existing: full, already: false as const }
  })

  return {
    alreadyVerified: refreshed.already,
    matched: match.matched,
    verifiedAt: refreshed.existing.pickupVerifiedAt!.toISOString(),
    order: refreshed.existing,
  }
}

export async function rejectRiderPickupPackage(input: {
  riderId: string
  riderName: string
  riderStoreId: string
  orderNumber: string
  reason: string
  packageId?: string
  condition?: 'intact' | 'damaged'
  note?: string
}) {
  const order = await prisma.order.findFirst({
    where: { number: input.orderNumber, riderId: input.riderId },
    include: riderOrderDetailInclude,
  })
  if (!order) throw new HttpError(404, 'Order not found for this rider', 'ORDER_NOT_FOUND')
  if (['delivered', 'cancelled', 'collected', 'delivery_failed', 'out_for_delivery'].includes(order.status)) {
    throw new HttpError(409, 'Cannot reject pickup after dispatch or closure', 'ORDER_CLOSED')
  }
  if (order.status !== 'preparing') {
    throw new HttpError(409, 'Confirm the order before rejecting a pickup package', 'NOT_READY_FOR_PICKUP_VERIFY')
  }
  if (order.pickupRejectedAt) {
    throw new HttpError(409, 'Pickup package was already rejected for this order', 'PICKUP_ALREADY_REJECTED')
  }

  const cleanReason = input.reason.trim()
  const pkg = (input.packageId || expectedPackageCode(order)).trim()
  const cond = input.condition || ''
  const cleanNote = (input.note || '').trim()

  const { rejection, refreshed } = await prisma.$transaction(async (tx) => {
    const now = new Date()
    const locked = await tx.order.updateMany({
      where: {
        id: order.id,
        riderId: input.riderId,
        status: 'preparing',
        pickupRejectedAt: null,
      },
      data: {
        pickupRejectedAt: now,
        pickupRejectionReason: cleanReason,
        pickupRejectedByRiderId: input.riderId,
        pickupVerifiedAt: null,
        pickupVerifiedCodeNorm: '',
        pickupVerifiedByRiderId: null,
        pickupQuantityVerified: false,
        ...(cond ? { pickupPackageCondition: cond } : {}),
      },
    })
    if (locked.count !== 1) {
      throw new HttpError(409, 'Order pickup state changed elsewhere. Refresh and retry.', 'PICKUP_REJECT_CONFLICT')
    }

    const created = await tx.pickupRejection.create({
      data: {
        orderId: order.id,
        riderId: input.riderId,
        storeId: order.storeId,
        reason: cleanReason,
        packageId: pkg,
        condition: cond,
        note: cleanNote,
      },
    })

    await tx.orderActivity.create({
      data: {
        orderId: order.id,
        label: 'Pickup package rejected',
        detail: `[rider:${input.riderId}] ${pkg}${cond ? ` (${cond})` : ''} — ${cleanReason}${cleanNote ? `: ${cleanNote}` : ''}`,
        actor: input.riderName,
      },
    })

    await tx.notice.create({
      data: {
        title: `Pickup rejected · ${order.number}`,
        body: `${input.riderName} rejected package ${pkg}: ${cleanReason}${cleanNote ? ` (${cleanNote})` : ''}`,
        at: 'Just now',
        page: 'orders',
      },
    })

    const full = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      include: riderOrderDetailInclude,
    })

    return { rejection: created, refreshed: full }
  })

  return { rejection, order: refreshed }
}

export function assertNotPickupRejected(order: { pickupRejectedAt?: Date | null }) {
  if (order.pickupRejectedAt) {
    throw new HttpError(
      409,
      'This package was rejected at pickup and cannot enter delivery',
      'PICKUP_REJECTED',
    )
  }
}

export function assertPickupVerified(order: {
  pickupVerifiedAt?: Date | null
  pickupQuantityVerified?: boolean | null
  pickupRejectedAt?: Date | null
  status: string
}) {
  assertNotPickupRejected(order)
  if (!order.pickupVerifiedAt || !order.pickupQuantityVerified) {
    throw new HttpError(
      409,
      'Verify the order barcode/SKU at the pharmacy before marking pickup',
      'PICKUP_VERIFY_REQUIRED',
    )
  }
}

export function assertPickupVerifiedForRider(order: {
  pickupVerifiedAt?: Date | null
  pickupVerifiedByRiderId?: string | null
  pickupQuantityVerified?: boolean | null
  pickupRejectedAt?: Date | null
  status: string
}, riderId: string, verifiedAfter?: Date) {
  assertPickupVerified(order)
  if (order.pickupVerifiedByRiderId !== riderId ||
      (verifiedAfter && (!order.pickupVerifiedAt || order.pickupVerifiedAt < verifiedAfter))) {
    throw new HttpError(409, 'Verify pickup again as the assigned rider', 'PICKUP_VERIFY_RIDER_MISMATCH')
  }
}

/** Extract destination coords from order.addressJson when present — never invent. */
export function destinationCoordsFromAddressJson(addressJson: Prisma.JsonValue | Prisma.InputJsonValue | null | undefined) {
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
