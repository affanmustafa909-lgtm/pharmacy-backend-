import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { deliveryProofRequired } from './deliveryPolicy.js'
import {
  deliveryGpsRequired,
  deliverySignatureRequired,
  verifyPodGps,
} from './podGps.js'

export const PROOF_DIR = path.resolve('private/delivery-proofs')
fs.mkdirSync(PROOF_DIR, { recursive: true })

const ALLOWED = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp'])
const MAX_BYTES = 5 * 1024 * 1024

export function detectProofMime(buffer: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' &&
      buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

export type ProofKind =
  | 'photo'
  | 'signature'
  | 'failed_evidence'
  | 'pickup_damage'
  | 'exception_evidence'
  | 'return_evidence'

export function assertProofReadyForDelivery(
  _orderId: string,
  proofsCount: number,
  kinds?: { photo: number; signature: number; gpsVerified: boolean },
) {
  if (deliveryProofRequired() && (kinds ? kinds.photo < 1 : proofsCount < 1)) {
    throw new HttpError(400, 'Upload proof of delivery photo before completing the order')
  }
  if (deliverySignatureRequired() && kinds && kinds.signature < 1) {
    throw new HttpError(400, 'Capture the customer signature before completing the order')
  }
  if (deliveryGpsRequired() && kinds && !kinds.gpsVerified) {
    throw new HttpError(400, 'Verified GPS at the delivery location is required before completing the order')
  }
}

export async function countPodEvidence(orderId: string, attemptStartedAt?: Date | null) {
  const rows = await prisma.deliveryProof.findMany({
    where: { orderId, ...(attemptStartedAt ? { createdAt: { gte: attemptStartedAt } } : {}) },
    select: { kind: true, gpsVerified: true },
  })
  return {
    photo: rows.filter((r) => r.kind === 'photo').length,
    signature: rows.filter((r) => r.kind === 'signature').length,
    failedEvidence: rows.filter((r) => r.kind === 'failed_evidence').length,
    pickupDamage: rows.filter((r) => r.kind === 'pickup_damage').length,
    exceptionEvidence: rows.filter((r) => r.kind === 'exception_evidence').length,
    returnEvidence: rows.filter((r) => r.kind === 'return_evidence').length,
    gpsVerified: rows.some(
      (r) =>
        r.gpsVerified &&
        (r.kind === 'photo' || r.kind === 'signature'),
    ),
    total: rows.filter(
      (r) =>
        r.kind !== 'pickup_damage' &&
        r.kind !== 'exception_evidence' &&
        r.kind !== 'return_evidence',
    ).length,
  }
}

export async function saveDeliveryProof(input: {
  orderId: string
  riderId: string
  buffer: Buffer
  mimeType: string
  originalName?: string
  kind?: ProofKind
  lat?: number | null
  lng?: number | null
  note?: string
  addressJson?: import('@prisma/client').Prisma.JsonValue | null
  requireGps?: boolean
}) {
  const kind: ProofKind = input.kind || 'photo'
  if (!ALLOWED.has(input.mimeType)) {
    throw new HttpError(400, 'Proof must be a JPEG, PNG, or WebP image')
  }
  if (input.buffer.byteLength > MAX_BYTES) {
    throw new HttpError(400, 'Proof image must be 5 MB or smaller')
  }
  if (input.buffer.byteLength < 1) {
    throw new HttpError(400, 'Proof image is empty')
  }
  const detected = detectProofMime(input.buffer)
  const declared = input.mimeType === 'image/jpg' ? 'image/jpeg' : input.mimeType
  if (!detected || detected !== declared) throw new HttpError(400, 'Proof image type does not match its contents')
  if ((input.lat == null) !== (input.lng == null) ||
      (input.lat != null && (!Number.isFinite(input.lat) || input.lat < -90 || input.lat > 90)) ||
      (input.lng != null && (!Number.isFinite(input.lng) || input.lng < -180 || input.lng > 180))) {
    throw new HttpError(400, 'Provide valid latitude and longitude together')
  }
  // Blank / near-empty canvas exports are tiny; require a real ink capture for signatures.
  if (kind === 'signature' && input.buffer.byteLength < 800) {
    throw new HttpError(400, 'Signature is empty — ask the customer to sign on screen')
  }

  let gpsVerified = false
  let gpsDistanceM: number | null = null
  const lat = input.lat ?? null
  const lng = input.lng ?? null
  if (lat != null && lng != null) {
    const check = verifyPodGps({ addressJson: input.addressJson, lat, lng })
    gpsDistanceM = check.distanceM
    gpsVerified = check.ok
    if (input.requireGps && !check.ok) {
      throw new HttpError(400, check.reason || 'GPS verification failed', 'POD_GPS_FAILED')
    }
  } else if (input.requireGps || (kind !== 'failed_evidence' && deliveryGpsRequired() && kind === 'photo')) {
    // Soft: photo can upload without GPS; delivery gate still enforces verified GPS on complete.
  }

  const ext =
    input.mimeType === 'image/png' ? '.png' : input.mimeType === 'image/webp' ? '.webp' : '.jpg'
  const storageKey = `pod-${kind}-${randomBytes(16).toString('hex')}${ext}`
  const fullPath = path.join(PROOF_DIR, storageKey)
  const contentHash = createHash('sha256').update(input.buffer).digest('hex')
  let written = false
  let proof
  try {
    proof = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${input.orderId} FOR UPDATE`
      const order = await tx.order.findUnique({ where: { id: input.orderId }, select: {
        riderId: true, status: true, lastDeliveryRetryAt: true,
      } })
      if (!order || order.riderId !== input.riderId || !['preparing', 'out_for_delivery', 'delivery_failed'].includes(order.status)) {
        throw new HttpError(409, 'Order changed before proof was saved')
      }
      const existing = await tx.deliveryProof.findUnique({
        where: { orderId_kind_contentHash: { orderId: input.orderId, kind, contentHash } },
      })
      if (existing) {
        if (order.lastDeliveryRetryAt && existing.createdAt < order.lastDeliveryRetryAt) {
          throw new HttpError(409, 'Capture new evidence for the current delivery attempt', 'POD_DUPLICATE')
        }
        return existing
      }
      if (kind === 'signature' || kind === 'failed_evidence') {
        const duplicate = await tx.deliveryProof.findFirst({ where: { orderId: input.orderId, kind } })
        if (duplicate) throw new HttpError(409, `A ${kind.replace('_', ' ')} was already submitted for this order`, 'POD_DUPLICATE')
      }
      fs.writeFileSync(fullPath, input.buffer, { flag: 'wx' })
      written = true
      return tx.deliveryProof.create({ data: {
        orderId: input.orderId, riderId: input.riderId, kind, storageKey, contentHash,
        mimeType: input.mimeType, byteSize: input.buffer.byteLength,
        lat: lat ?? undefined, lng: lng ?? undefined, gpsVerified,
        gpsDistanceM: gpsDistanceM ?? undefined, note: input.note?.trim() || '',
      } })
    })
  } catch (error) {
    if (written) {
      // A commit response can be lost. Keep the file if the database cannot confirm its absence.
      const saved = await prisma.deliveryProof.findFirst({ where: { storageKey }, select: { id: true } }).catch(() => undefined)
      if (saved === null) fs.unlinkSync(fullPath)
    }
    throw error
  }

  return {
    id: proof.id,
    kind: proof.kind,
    createdAt: proof.createdAt.toISOString(),
    mimeType: proof.mimeType,
    byteSize: proof.byteSize,
    lat: proof.lat,
    lng: proof.lng,
    gpsVerified: proof.gpsVerified,
    gpsDistanceM: proof.gpsDistanceM,
    note: proof.note,
  }
}

export async function resolveProofFile(storageKey: string) {
  const safe = path.basename(storageKey)
  if (safe !== storageKey || storageKey.includes('..')) {
    throw new HttpError(400, 'Invalid proof path')
  }
  const fullPath = path.join(PROOF_DIR, safe)
  if (!fs.existsSync(fullPath)) throw new HttpError(404, 'Proof file not found')
  return fullPath
}
