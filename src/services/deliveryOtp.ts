import { createHash, randomInt } from 'node:crypto'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { notifyCustomer } from './notifications.js'
import {
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_MS,
  OTP_TTL_MS,
  deliveryOtpRequired,
} from './deliveryPolicy.js'

function otpPepper() {
  return process.env.OTP_PEPPER || process.env.JWT_SECRET || 'hera-dev-otp-pepper'
}

export function hashDeliveryOtp(orderId: string, code: string) {
  return createHash('sha256').update(`${otpPepper()}:${orderId}:${code}`).digest('hex')
}

function generateCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

export function assertOtpReadyForDelivery(order: {
  deliveryOtpVerifiedAt?: Date | null
}) {
  if (!deliveryOtpRequired()) return
  if (!order.deliveryOtpVerifiedAt) {
    throw new HttpError(400, 'Verify the customer delivery OTP before completing delivery')
  }
}

/** Issue a new OTP for an out-for-delivery order. Plaintext is only sent to the customer channel. */
export async function issueDeliveryOtp(input: {
  orderId: string
  orderNumber: string
  customerId: string
  status: string
}) {
  if (input.status !== 'out_for_delivery') {
    throw new HttpError(400, 'OTP can only be issued when the order is out for delivery')
  }

  const existing = await prisma.order.findUnique({
    where: { id: input.orderId },
    select: {
      deliveryOtpVerifiedAt: true,
      deliveryOtpSentAt: true,
      status: true,
    },
  })
  if (!existing) throw new HttpError(404, 'Order not found')
  if (existing.deliveryOtpVerifiedAt) {
    throw new HttpError(409, 'Delivery OTP was already verified for this order', 'OTP_ALREADY_VERIFIED')
  }
  if (
    existing.deliveryOtpSentAt &&
    Date.now() - existing.deliveryOtpSentAt.getTime() < OTP_RESEND_COOLDOWN_MS
  ) {
    throw new HttpError(429, 'Wait before requesting another delivery OTP', 'OTP_COOLDOWN')
  }

  const code = generateCode()
  const now = new Date()
  const expiresAt = new Date(now.getTime() + OTP_TTL_MS)

  const locked = await prisma.order.updateMany({
    where: {
      id: input.orderId,
      status: 'out_for_delivery',
      deliveryOtpVerifiedAt: null,
    },
    data: {
      deliveryOtpHash: hashDeliveryOtp(input.orderId, code),
      deliveryOtpExpiresAt: expiresAt,
      deliveryOtpAttempts: 0,
      deliveryOtpSentAt: now,
      deliveryOtpVerifiedAt: null,
    },
  })
  if (locked.count !== 1) {
    throw new HttpError(409, 'Order changed before the OTP could be issued', 'OTP_CONFLICT')
  }

  // Customer in-app notification is the configured delivery channel.
  // Do not put the OTP in structured `data` (may be forwarded to push payloads).
  await notifyCustomer({
    customerId: input.customerId,
    type: 'delivery_otp',
    title: 'Delivery verification code',
    body: `Your Hera delivery code for ${input.orderNumber} is ${code}. Share it only with the assigned rider at your door. It expires in 10 minutes.`,
    data: { orderNumber: input.orderNumber, kind: 'delivery_otp' },
  })

  return {
    sent: true,
    channel: 'customer_notification' as const,
    expiresAt: expiresAt.toISOString(),
    smsConfigured: Boolean(process.env.SMS_PROVIDER || process.env.TWILIO_ACCOUNT_SID),
    emailConfigured: Boolean(process.env.SMTP_HOST || process.env.EMAIL_FROM),
  }
}

export async function verifyDeliveryOtp(input: {
  orderId: string
  code: string
}) {
  const order = await prisma.order.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      status: true,
      deliveryOtpHash: true,
      deliveryOtpExpiresAt: true,
      deliveryOtpAttempts: true,
      deliveryOtpVerifiedAt: true,
    },
  })
  if (!order) throw new HttpError(404, 'Order not found')
  if (order.status !== 'out_for_delivery') {
    throw new HttpError(400, 'OTP verification is only allowed while out for delivery')
  }
  if (order.deliveryOtpVerifiedAt) {
    throw new HttpError(409, 'Delivery OTP was already verified', 'OTP_ALREADY_VERIFIED')
  }
  if (!order.deliveryOtpHash || !order.deliveryOtpExpiresAt) {
    throw new HttpError(400, 'Request a delivery OTP first')
  }
  if (order.deliveryOtpAttempts >= OTP_MAX_ATTEMPTS) {
    throw new HttpError(429, 'Too many incorrect OTP attempts', 'OTP_LOCKED')
  }
  if (order.deliveryOtpExpiresAt.getTime() < Date.now()) {
    throw new HttpError(400, 'Delivery OTP has expired. Request a new code.', 'OTP_EXPIRED')
  }

  const candidate = hashDeliveryOtp(order.id, input.code.trim())
  if (candidate !== order.deliveryOtpHash) {
    await prisma.order.update({
      where: { id: order.id },
      data: { deliveryOtpAttempts: { increment: 1 } },
    })
    throw new HttpError(400, 'Incorrect delivery OTP', 'OTP_INVALID')
  }

  const locked = await prisma.order.updateMany({
    where: {
      id: order.id,
      status: 'out_for_delivery',
      deliveryOtpVerifiedAt: null,
      deliveryOtpHash: order.deliveryOtpHash,
    },
    data: {
      deliveryOtpVerifiedAt: new Date(),
      deliveryOtpHash: null,
      deliveryOtpExpiresAt: null,
    },
  })
  if (locked.count !== 1) {
    throw new HttpError(409, 'OTP was already verified or the order changed', 'OTP_CONFLICT')
  }

  return { verified: true as const, verifiedAt: new Date().toISOString() }
}
