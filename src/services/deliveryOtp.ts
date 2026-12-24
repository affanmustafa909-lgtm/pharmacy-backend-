import { createHash, randomInt } from 'node:crypto'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { notifyCustomer } from './notifications.js'
import {
  OTP_MAX_ATTEMPTS,
  OTP_RESEND_COOLDOWN_MS,
  OTP_TTL_MINUTES,
  OTP_TTL_MS,
  deliveryOtpRequired,
} from './deliveryPolicy.js'
import { buildDeliveryOtpEmail, sendMail, smtpConfigured } from './mail.js'

function otpPepper() {
  return process.env.OTP_PEPPER || process.env.JWT_SECRET || 'hera-dev-otp-pepper'
}

export function hashDeliveryOtp(orderId: string, code: string) {
  return createHash('sha256').update(`${otpPepper()}:${orderId}:${code}`).digest('hex')
}

function generateCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, '0')
}

function isValidEmail(email: string | null | undefined) {
  const value = String(email || '').trim().toLowerCase()
  return Boolean(value && value.includes('@') && value.includes('.'))
}

export function assertOtpReadyForDelivery(order: {
  deliveryOtpVerifiedAt?: Date | null
  deliveryOtpEmailStatus?: string | null
}) {
  if (!deliveryOtpRequired()) return
  if (!order.deliveryOtpVerifiedAt) {
    throw new HttpError(400, 'Verify the customer delivery OTP before completing delivery')
  }
  // Verified OTP implies a successful email path earlier; keep gate focused on verification.
}

function hasActivePendingOtp(order: {
  deliveryOtpHash: string | null
  deliveryOtpExpiresAt: Date | null
  deliveryOtpVerifiedAt: Date | null
  deliveryOtpEmailStatus: string
}) {
  if (order.deliveryOtpVerifiedAt) return false
  if (!order.deliveryOtpHash || !order.deliveryOtpExpiresAt) return false
  if (order.deliveryOtpExpiresAt.getTime() <= Date.now()) return false
  return order.deliveryOtpEmailStatus === 'sent'
}

export type IssueDeliveryOtpMode = 'arrive' | 'resend' | 'request'

/** Issue a new OTP for an out-for-delivery order. Plaintext is only emailed to the customer. */
export async function issueDeliveryOtp(input: {
  orderId: string
  orderNumber: string
  customerId: string
  status: string
  mode?: IssueDeliveryOtpMode
}) {
  if (input.status === 'delivered' || input.status === 'cancelled' || input.status === 'collected') {
    throw new HttpError(400, 'This order is already closed', 'ORDER_CLOSED')
  }
  if (input.status !== 'out_for_delivery') {
    throw new HttpError(400, 'OTP can only be issued when the order is out for delivery')
  }

  const mode: IssueDeliveryOtpMode = input.mode || 'request'

  const existing = await prisma.order.findUnique({
    where: { id: input.orderId },
    select: {
      id: true,
      number: true,
      status: true,
      customerId: true,
      deliveryOtpVerifiedAt: true,
      deliveryOtpSentAt: true,
      deliveryOtpHash: true,
      deliveryOtpExpiresAt: true,
      deliveryOtpEmailStatus: true,
      deliveryArrivedAt: true,
      store: { select: { name: true } },
      customer: { select: { email: true, name: true } },
    },
  })
  if (!existing) throw new HttpError(404, 'Order not found')
  if (existing.deliveryOtpVerifiedAt) {
    throw new HttpError(409, 'Delivery OTP was already verified for this order', 'OTP_ALREADY_VERIFIED')
  }

  // Repeated Arrived: reuse active emailed OTP — do not regenerate.
  if (mode === 'arrive' && hasActivePendingOtp(existing)) {
    const cooldownMs = existing.deliveryOtpSentAt
      ? Math.max(0, OTP_RESEND_COOLDOWN_MS - (Date.now() - existing.deliveryOtpSentAt.getTime()))
      : 0
    return {
      sent: true,
      reused: true,
      channel: 'email' as const,
      expiresAt: existing.deliveryOtpExpiresAt!.toISOString(),
      emailStatus: 'sent' as const,
      emailConfigured: smtpConfigured(),
      resendAvailableInSec: Math.ceil(cooldownMs / 1000),
      customerEmailMasked: maskEmail(existing.customer.email),
    }
  }

  if (
    (mode === 'resend' || mode === 'request') &&
    existing.deliveryOtpSentAt &&
    Date.now() - existing.deliveryOtpSentAt.getTime() < OTP_RESEND_COOLDOWN_MS
  ) {
    const waitSec = Math.ceil(
      (OTP_RESEND_COOLDOWN_MS - (Date.now() - existing.deliveryOtpSentAt.getTime())) / 1000,
    )
    throw new HttpError(429, `Wait ${waitSec}s before requesting another delivery OTP`, 'OTP_COOLDOWN')
  }

  if (!smtpConfigured()) {
    throw new HttpError(
      503,
      'Delivery email is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS, and SMTP_FROM.',
      'SMTP_NOT_CONFIGURED',
    )
  }

  if (!isValidEmail(existing.customer.email)) {
    throw new HttpError(
      400,
      'Customer email is missing or invalid. Update the customer profile before delivery OTP.',
      'INVALID_EMAIL',
    )
  }

  const code = generateCode()
  const now = new Date()
  const expiresAt = new Date(now.getTime() + OTP_TTL_MS)
  const hash = hashDeliveryOtp(input.orderId, code)

  // Invalidate any previous OTP and store the new hash before sending email.
  const locked = await prisma.order.updateMany({
    where: {
      id: input.orderId,
      status: 'out_for_delivery',
      deliveryOtpVerifiedAt: null,
    },
    data: {
      deliveryOtpHash: hash,
      deliveryOtpExpiresAt: expiresAt,
      deliveryOtpAttempts: 0,
      deliveryOtpSentAt: now,
      deliveryOtpVerifiedAt: null,
      deliveryOtpEmailStatus: 'pending',
      deliveryOtpEmailError: '',
      deliveryArrivedAt: existing.deliveryArrivedAt ?? (mode === 'arrive' ? now : existing.deliveryArrivedAt),
    },
  })
  if (locked.count !== 1) {
    throw new HttpError(409, 'Order changed before the OTP could be issued', 'OTP_CONFLICT')
  }

  const pharmacyName = existing.store.name || 'Hera Pharmacy'
  const emailContent = buildDeliveryOtpEmail({
    pharmacyName,
    orderNumber: existing.number,
    code,
    expiresMinutes: OTP_TTL_MINUTES,
  })

  try {
    await sendMail({
      to: existing.customer.email,
      subject: emailContent.subject,
      text: emailContent.text,
      html: emailContent.html,
    })
  } catch (error) {
    const message =
      error instanceof HttpError
        ? error.message
        : error instanceof Error
          ? error.message
          : 'Email sending failed'
    const codeName = error instanceof HttpError ? error.code : 'SMTP_SEND_FAILED'
    await prisma.order.update({
      where: { id: input.orderId },
      data: {
        deliveryOtpEmailStatus: 'failed',
        deliveryOtpEmailError: message.slice(0, 500),
        // Keep hash so a controlled resend can rotate after cooldown; delivery stays blocked until verify.
      },
    })
    throw error instanceof HttpError
      ? error
      : new HttpError(502, message, typeof codeName === 'string' ? codeName : 'SMTP_SEND_FAILED')
  }

  await prisma.order.update({
    where: { id: input.orderId },
    data: {
      deliveryOtpEmailStatus: 'sent',
      deliveryOtpEmailError: '',
      deliveryOtpEmailSentAt: now,
    },
  })

  // In-app / Firebase inbox — do not include the OTP digits (email is the secure channel).
  await notifyCustomer({
    customerId: input.customerId,
    type: 'delivery_otp',
    title: 'Delivery verification code',
    body: `Your delivery code for ${input.orderNumber} was sent to your email. It expires in ${OTP_TTL_MINUTES} minutes. Share it only with the assigned rider at your door.`,
    data: { orderNumber: input.orderNumber, kind: 'delivery_otp', channel: 'email' },
  })

  return {
    sent: true,
    reused: false,
    channel: 'email' as const,
    expiresAt: expiresAt.toISOString(),
    emailStatus: 'sent' as const,
    emailConfigured: true,
    resendAvailableInSec: Math.ceil(OTP_RESEND_COOLDOWN_MS / 1000),
    customerEmailMasked: maskEmail(existing.customer.email),
  }
}

export async function markRiderArrivedAndIssueOtp(input: {
  orderId: string
  orderNumber: string
  customerId: string
  status: string
}) {
  if (input.status !== 'out_for_delivery') {
    throw new HttpError(400, 'Mark arrived only after pickup (out for delivery)')
  }
  const now = new Date()
  await prisma.order.updateMany({
    where: { id: input.orderId, status: 'out_for_delivery', deliveryArrivedAt: null },
    data: { deliveryArrivedAt: now },
  })
  return issueDeliveryOtp({ ...input, mode: 'arrive' })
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
      deliveryOtpEmailStatus: true,
    },
  })
  if (!order) throw new HttpError(404, 'Order not found')
  if (order.status === 'delivered' || order.status === 'cancelled' || order.status === 'collected') {
    throw new HttpError(400, 'This order is already closed', 'ORDER_CLOSED')
  }
  if (order.status !== 'out_for_delivery') {
    throw new HttpError(400, 'OTP verification is only allowed while out for delivery')
  }
  if (order.deliveryOtpVerifiedAt) {
    throw new HttpError(409, 'Delivery OTP was already verified', 'OTP_ALREADY_VERIFIED')
  }
  if (order.deliveryOtpEmailStatus === 'failed' || order.deliveryOtpEmailStatus === 'pending') {
    throw new HttpError(
      400,
      'Delivery OTP email was not sent successfully. Resend the code to the customer first.',
      'OTP_EMAIL_REQUIRED',
    )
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

  const normalized = input.code.trim()
  if (!/^\d{6}$/.test(normalized)) {
    throw new HttpError(400, 'Enter the 6-digit delivery OTP', 'OTP_INVALID')
  }

  const candidate = hashDeliveryOtp(order.id, normalized)
  if (candidate !== order.deliveryOtpHash) {
    const attempt = await prisma.order.updateMany({
      where: { id: order.id, status: 'out_for_delivery', deliveryOtpVerifiedAt: null,
        deliveryOtpHash: order.deliveryOtpHash, deliveryOtpAttempts: { lt: OTP_MAX_ATTEMPTS },
        deliveryOtpExpiresAt: { gt: new Date() } },
      data: { deliveryOtpAttempts: { increment: 1 } },
    })
    if (attempt.count !== 1) throw new HttpError(409, 'OTP changed or attempts are exhausted', 'OTP_CONFLICT')
    throw new HttpError(400, 'Incorrect delivery OTP', 'OTP_INVALID')
  }

  const verifiedAt = new Date()
  const locked = await prisma.order.updateMany({
    where: {
      id: order.id,
      status: 'out_for_delivery',
      deliveryOtpVerifiedAt: null,
      deliveryOtpHash: order.deliveryOtpHash,
      deliveryOtpAttempts: { lt: OTP_MAX_ATTEMPTS },
      deliveryOtpExpiresAt: { gt: verifiedAt },
    },
    data: {
      deliveryOtpVerifiedAt: verifiedAt,
      deliveryOtpHash: null,
      deliveryOtpExpiresAt: null,
    },
  })
  if (locked.count !== 1) {
    throw new HttpError(409, 'OTP was already verified or the order changed', 'OTP_CONFLICT')
  }

  return { verified: true as const, verifiedAt: verifiedAt.toISOString() }
}

export function getDeliveryOtpPublicStatus(order: {
  deliveryOtpVerifiedAt?: Date | null
  deliveryOtpExpiresAt?: Date | null
  deliveryOtpSentAt?: Date | null
  deliveryOtpAttempts?: number | null
  deliveryOtpEmailStatus?: string | null
  deliveryOtpEmailError?: string | null
  deliveryOtpEmailSentAt?: Date | null
  deliveryArrivedAt?: Date | null
  deliveryOtpHash?: string | null
}) {
  const verified = Boolean(order.deliveryOtpVerifiedAt)
  const emailStatus = order.deliveryOtpEmailStatus || (order.deliveryOtpSentAt ? 'sent' : '')
  const pending =
    Boolean(order.deliveryOtpHash) &&
    Boolean(order.deliveryOtpExpiresAt) &&
    !verified &&
    emailStatus === 'sent'
  const cooldownMs =
    order.deliveryOtpSentAt != null
      ? Math.max(0, OTP_RESEND_COOLDOWN_MS - (Date.now() - order.deliveryOtpSentAt.getTime()))
      : 0
  return {
    otpRequired: deliveryOtpRequired(),
    otpVerified: verified,
    otpVerifiedAt: order.deliveryOtpVerifiedAt?.toISOString() ?? null,
    otpPending: pending,
    otpExpiresAt: order.deliveryOtpExpiresAt?.toISOString() ?? null,
    otpSentAt: order.deliveryOtpSentAt?.toISOString() ?? null,
    otpAttempts: order.deliveryOtpAttempts ?? 0,
    otpMaxAttempts: OTP_MAX_ATTEMPTS,
    otpResendAvailableInSec: Math.ceil(cooldownMs / 1000),
    arrivedAt: order.deliveryArrivedAt?.toISOString() ?? null,
    emailStatus: emailStatus || null,
    emailSentAt: order.deliveryOtpEmailSentAt?.toISOString() ?? null,
    emailError: order.deliveryOtpEmailError || null,
    // Never expose hash or plaintext OTP.
  }
}

function maskEmail(email: string) {
  const value = email.trim().toLowerCase()
  const [local, domain] = value.split('@')
  if (!local || !domain) return '***'
  const visible = local.slice(0, Math.min(2, local.length))
  return `${visible}***@${domain}`
}
