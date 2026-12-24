import nodemailer from 'nodemailer'
import type { Transporter } from 'nodemailer'
import { HttpError } from '../lib/http.js'

export type SmtpConfig = {
  host: string
  port: number
  user: string
  pass: string
  from: string
}

/** In-memory capture for tests when SMTP_MOCK=1 (never returns OTP via API). */
const mockOutbox: Array<{ to: string; subject: string; text: string; html: string; at: Date }> = []

export function clearMailMockOutbox() {
  mockOutbox.length = 0
}

export function getMailMockOutbox() {
  return [...mockOutbox]
}

export function isSmtpMockMode() {
  return process.env.SMTP_MOCK === '1' || process.env.SMTP_MOCK === 'true'
}

export function readSmtpConfig(): SmtpConfig | null {
  const host = (process.env.SMTP_HOST || '').trim()
  const user = (process.env.SMTP_USER || '').trim()
  const pass = (process.env.SMTP_PASS || '').trim()
  const from = (process.env.SMTP_FROM || process.env.EMAIL_FROM || user || '').trim()
  const port = Number(process.env.SMTP_PORT || 587)
  if (!host || !user || !pass || !from) return null
  if (!Number.isFinite(port) || port <= 0) return null
  return { host, port, user, pass, from }
}

export function smtpConfigured() {
  return isSmtpMockMode() || Boolean(readSmtpConfig())
}

let cachedTransporter: Transporter | null = null
let cachedKey = ''

function getTransporter(config: SmtpConfig): Transporter {
  const key = `${config.host}|${config.port}|${config.user}`
  if (cachedTransporter && cachedKey === key) return cachedTransporter
  cachedTransporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: false,
    requireTLS: true,
    auth: {
      user: config.user,
      pass: config.pass,
    },
  })
  cachedKey = key
  return cachedTransporter
}

export async function verifySmtpConnection() {
  if (isSmtpMockMode()) {
    return { ok: true as const, mode: 'mock' as const, message: 'SMTP mock mode is active' }
  }
  const config = readSmtpConfig()
  if (!config) {
    throw new HttpError(
      400,
      'SMTP is not configured. Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, and SMTP_FROM.',
      'SMTP_NOT_CONFIGURED',
    )
  }
  try {
    await getTransporter(config).verify()
    return {
      ok: true as const,
      mode: 'live' as const,
      message: `Connected to ${config.host}:${config.port} as ${config.user}`,
      host: config.host,
      port: config.port,
      user: config.user,
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'SMTP connection failed'
    throw new HttpError(502, `SMTP connection failed: ${message}`, 'SMTP_CONNECTION_FAILED')
  }
}

export async function sendMail(input: {
  to: string
  subject: string
  text: string
  html: string
}) {
  const to = input.to.trim().toLowerCase()
  if (!to || !to.includes('@')) {
    throw new HttpError(400, 'Customer email address is missing or invalid', 'INVALID_EMAIL')
  }

  if (isSmtpMockMode()) {
    mockOutbox.push({
      to,
      subject: input.subject,
      text: input.text,
      html: input.html,
      at: new Date(),
    })
    return { messageId: `mock-${Date.now()}`, accepted: [to] as string[] }
  }

  const config = readSmtpConfig()
  if (!config) {
    throw new HttpError(
      503,
      'Email delivery is not configured. Ask an admin to set SMTP credentials.',
      'SMTP_NOT_CONFIGURED',
    )
  }

  try {
    const info = await getTransporter(config).sendMail({
      from: config.from,
      to,
      subject: input.subject,
      text: input.text,
      html: input.html,
    })
    return {
      messageId: String(info.messageId || ''),
      accepted: (info.accepted || []).map(String),
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Email send failed'
    const lower = message.toLowerCase()
    if (lower.includes('invalid login') || lower.includes('authentication') || lower.includes('eauth')) {
      throw new HttpError(502, 'SMTP authentication failed. Check SMTP_USER and SMTP_PASS (App Password).', 'SMTP_AUTH_FAILED')
    }
    if (lower.includes('econn') || lower.includes('connect') || lower.includes('timeout')) {
      throw new HttpError(502, `SMTP connection failed: ${message}`, 'SMTP_CONNECTION_FAILED')
    }
    throw new HttpError(502, `Email sending failed: ${message}`, 'SMTP_SEND_FAILED')
  }
}

export async function sendAdminTestEmail(to: string) {
  const target = to.trim().toLowerCase()
  if (!target.includes('@')) {
    throw new HttpError(400, 'Enter a valid test email address', 'INVALID_EMAIL')
  }
  await verifySmtpConnection()
  const result = await sendMail({
    to: target,
    subject: 'Hera Pharmacy — SMTP test',
    text: 'This is a test email from the Hera Pharmacy admin portal. SMTP is working.',
    html: `
      <div style="font-family:Segoe UI,Arial,sans-serif;line-height:1.5;color:#0f172a">
        <h2 style="margin:0 0 12px">Hera Pharmacy</h2>
        <p>This is a test email from the admin portal.</p>
        <p style="color:#64748b;font-size:13px">If you received this, Gmail SMTP is configured correctly.</p>
      </div>
    `,
  })
  return { ok: true as const, to: target, messageId: result.messageId }
}

export function buildRegistrationVerificationEmail(input: {
  customerName: string
  code: string
  expiresMinutes: number
}) {
  const name = input.customerName.trim() || 'there'
  const minutes = input.expiresMinutes
  const text = [
    'Welcome to Hera Pharmacy',
    '',
    `Hi ${name},`,
    `Your email verification code is: ${input.code}`,
    `This code expires in ${minutes} minutes.`,
    '',
    'Enter this code in the Hera app to finish creating your account.',
  ].join('\n')

  const html = `
<div style="font-family:Segoe UI,Arial,sans-serif;line-height:1.5;color:#0f172a;max-width:520px">
  <h2 style="margin:0 0 12px;color:#0f766e">Hera Pharmacy</h2>
  <p>Hi ${name},</p>
  <p>Use this code to verify your email and finish registration:</p>
  <div style="margin:16px 0;padding:16px;border-radius:12px;background:#ecfdf5;border:1px solid #a7f3d0;text-align:center;font-size:32px;letter-spacing:0.25em;font-weight:800;color:#065f46">${input.code}</div>
  <p style="color:#64748b;font-size:13px">Expires in ${minutes} minutes.</p>
</div>`

  return { text, html }
}

export function buildPasswordResetEmail(input: { code: string; expiresMinutes: number }) {
  const text = [
    'Hera Pharmacy password reset',
    '',
    `Your reset code is: ${input.code}`,
    `It expires in ${input.expiresMinutes} minutes.`,
    '',
    'If you did not request this, you can ignore this email.',
  ].join('\n')
  const html = `
<div style="font-family:Segoe UI,Arial,sans-serif;line-height:1.5;color:#0f172a;max-width:520px">
  <h2 style="margin:0 0 12px">Password reset</h2>
  <p>Your one-time reset code:</p>
  <div style="margin:16px 0;padding:16px;border-radius:12px;background:#f1f5f9;text-align:center;font-size:28px;letter-spacing:0.2em;font-weight:700">${input.code}</div>
  <p style="color:#64748b;font-size:13px">Expires in ${input.expiresMinutes} minutes.</p>
</div>`
  return { text, html }
}

export function buildDeliveryOtpEmail(input: {
  pharmacyName: string
  orderNumber: string
  code: string
  expiresMinutes: number
  logoUrl?: string | null
}) {
  const pharmacy = input.pharmacyName.trim() || 'Hera Pharmacy'
  const minutes = input.expiresMinutes
  const logo = input.logoUrl
    ? `<img src="${input.logoUrl}" alt="${pharmacy}" width="120" style="display:block;margin:0 auto 16px" />`
    : `<div style="font-size:22px;font-weight:700;letter-spacing:0.02em;text-align:center;color:#0f766e;margin-bottom:16px">${pharmacy}</div>`

  const text = [
    `${pharmacy} delivery verification`,
    ``,
    `Order ${input.orderNumber}`,
    `Your delivery verification code is: ${input.code}`,
    `This code expires in ${minutes} minutes.`,
    ``,
    `Share this code only with the assigned Hera rider at your door.`,
    `Do not share it with anyone who contacts you by phone or message first.`,
  ].join('\n')

  const html = `
<!DOCTYPE html>
<html>
<body style="margin:0;padding:0;background:#f1f5f9">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;padding:24px 12px">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" style="max-width:520px;background:#ffffff;border-radius:16px;padding:28px 24px;border:1px solid #e2e8f0">
          <tr><td>${logo}</td></tr>
          <tr>
            <td style="font-family:Segoe UI,Arial,sans-serif;color:#0f172a">
              <h1 style="margin:0 0 8px;font-size:20px">Delivery verification code</h1>
              <p style="margin:0 0 16px;color:#475569;font-size:14px">
                Order <strong style="color:#0f172a">${input.orderNumber}</strong>
              </p>
              <div style="margin:20px 0;padding:18px;border-radius:12px;background:#ecfdf5;border:1px solid #a7f3d0;text-align:center">
                <div style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;color:#047857;font-weight:700;margin-bottom:8px">One-time code</div>
                <div style="font-size:36px;letter-spacing:0.28em;font-weight:800;color:#065f46;font-family:Consolas,Monaco,monospace">${input.code}</div>
              </div>
              <p style="margin:0 0 12px;font-size:14px;color:#334155">
                This code expires in <strong>${minutes} minutes</strong>.
              </p>
              <p style="margin:0;font-size:13px;color:#b45309;background:#fffbeb;border:1px solid #fde68a;border-radius:10px;padding:12px">
                Security warning: share this code only with your assigned rider at the door.
                Hera staff will never ask for this code by phone, SMS, or chat beforehand.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`.trim()

  return {
    subject: `${pharmacy}: delivery code for ${input.orderNumber}`,
    text,
    html,
  }
}
