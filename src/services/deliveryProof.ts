import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { deliveryProofRequired } from './deliveryPolicy.js'

export const PROOF_DIR = path.resolve('private/delivery-proofs')
fs.mkdirSync(PROOF_DIR, { recursive: true })

const ALLOWED = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp'])
const MAX_BYTES = 5 * 1024 * 1024

export function assertProofReadyForDelivery(_orderId: string, proofsCount: number) {
  if (!deliveryProofRequired()) return
  if (proofsCount < 1) {
    throw new HttpError(400, 'Upload proof of delivery before completing the order')
  }
}

export async function saveDeliveryProof(input: {
  orderId: string
  riderId: string
  buffer: Buffer
  mimeType: string
  originalName?: string
}) {
  if (!ALLOWED.has(input.mimeType)) {
    throw new HttpError(400, 'Proof must be a JPEG, PNG, or WebP image')
  }
  if (input.buffer.byteLength > MAX_BYTES) {
    throw new HttpError(400, 'Proof image must be 5 MB or smaller')
  }

  const ext =
    input.mimeType === 'image/png' ? '.png' : input.mimeType === 'image/webp' ? '.webp' : '.jpg'
  const storageKey = `pod-${randomBytes(16).toString('hex')}${ext}`
  const fullPath = path.join(PROOF_DIR, storageKey)
  fs.writeFileSync(fullPath, input.buffer)

  const proof = await prisma.deliveryProof.create({
    data: {
      orderId: input.orderId,
      riderId: input.riderId,
      storageKey,
      mimeType: input.mimeType,
      byteSize: input.buffer.byteLength,
    },
  })

  return {
    id: proof.id,
    createdAt: proof.createdAt.toISOString(),
    mimeType: proof.mimeType,
    byteSize: proof.byteSize,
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
