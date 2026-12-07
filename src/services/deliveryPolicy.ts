/** Feature flags for delivery verification. Defaults keep COD/collection working
 *  while OTP/proof can be enforced per environment. */

export function deliveryOtpRequired() {
  return process.env.DELIVERY_OTP_REQUIRED !== '0'
}

export function deliveryProofRequired() {
  return process.env.DELIVERY_PROOF_REQUIRED === '1'
}

export const OTP_TTL_MS = 5 * 60 * 1000
export const OTP_TTL_MINUTES = 5
export const OTP_MAX_ATTEMPTS = 5
export const OTP_RESEND_COOLDOWN_MS = 60 * 1000
