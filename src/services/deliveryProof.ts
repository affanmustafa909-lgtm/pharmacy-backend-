import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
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

export type ProofKind = 'photo' | 'signature' | 'failed_evidence'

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

export async function countPodEvidence(orderId: string) {
  const rows = await prisma.deliveryProof.findMany({
    where: { orderId },
    select: { kind: true, gpsVerified: true },
  })
  return {
    photo: rows.filter((r) => r.kind === 'photo').length,
    signature: rows.filter((r) => r.kind === 'signature').length,
    failedEvidence: rows.filter((r) => r.kind === 'failed_evidence').length,
    gpsVerified: rows.some((r) => r.gpsVerified),
    total: rows.length,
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
  // Blank / near-empty canvas exports are tiny; require a real ink capture for signatures.
  if (kind === 'signature' && input.buffer.byteLength < 800) {
    throw new HttpError(400, 'Signature is empty — ask the customer to sign on screen')
  }

  // Duplicate protection: one signature / one failed evidence per order (photos may append).
  if (kind === 'signature' || kind === 'failed_evidence') {
    const existing = await prisma.deliveryProof.findFirst({
      where: { orderId: input.orderId, kind },
      select: { id: true },
    })
    if (existing) {
      throw new HttpError(409, `A ${kind.replace('_', ' ')} was already submitted for this order`, 'POD_DUPLICATE')
    }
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
  fs.writeFileSync(fullPath, input.buffer)

  const proof = await prisma.deliveryProof.create({
    data: {
      orderId: input.orderId,
      riderId: input.riderId,
      kind,
      storageKey,
      mimeType: input.mimeType,
      byteSize: input.buffer.byteLength,
      lat: lat ?? undefined,
      lng: lng ?? undefined,
      gpsVerified,
      gpsDistanceM: gpsDistanceM ?? undefined,
      note: input.note?.trim() || '',
    },
  })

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
