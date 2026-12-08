import { prisma } from '../lib/prisma.js'

export type CurrencyCode = 'PKR' | 'USD'

export type CurrencyConfig = {
  /** ISO currency code used for new payments and system display. */
  code: CurrencyCode
  /** Display symbol shown in apps. */
  symbol: string
  /** Human-readable name. */
  name: string
  /** Locale used for number formatting. */
  locale: string
  /** Fraction digits for money display. */
  fractionDigits: number
  /**
   * Switching currency changes display formatting only.
   * Stored order/payment amounts are never recalculated.
   */
  convertsAmounts: false
  updatedAt: string | null
}

const CURRENCY_CATALOG: Record<CurrencyCode, Omit<CurrencyConfig, 'updatedAt'>> = {
  PKR: {
    code: 'PKR',
    symbol: 'Rs.',
    name: 'Pakistani Rupee',
    locale: 'en-PK',
    fractionDigits: 2,
    convertsAmounts: false,
  },
  USD: {
    code: 'USD',
    symbol: '$',
    name: 'US Dollar',
    locale: 'en-US',
    fractionDigits: 2,
    convertsAmounts: false,
  },
}

/** @deprecated Prefer CurrencyCode. Kept for older clients that still send Rs / $. */
export type AppCurrency = 'Rs' | '$'

let cache: { config: CurrencyConfig; loadedAt: number } | null = null
const CACHE_TTL_MS = 5_000

export function normalizeCurrencyCode(raw: unknown): CurrencyCode {
  const value = String(raw ?? '')
    .trim()
    .replace(/\.$/, '')
    .toUpperCase()
  if (value === 'USD' || value === '$' || value === 'DOLLAR' || value === 'DOLLARS') return 'USD'
  return 'PKR'
}

/** Legacy symbol/token used by early mobile/rider clients. */
export function normalizeCurrency(raw: unknown): AppCurrency {
  return normalizeCurrencyCode(raw) === 'USD' ? '$' : 'Rs'
}

export function currencySymbol(codeOrLegacy: unknown = 'PKR') {
  return buildCurrencyConfig(codeOrLegacy).symbol
}

export function currencyIso(codeOrLegacy: unknown = 'PKR'): CurrencyCode {
  return normalizeCurrencyCode(codeOrLegacy)
}

export function buildCurrencyConfig(
  codeOrLegacy: unknown = 'PKR',
  updatedAt: Date | string | null = null,
): CurrencyConfig {
  const code = normalizeCurrencyCode(codeOrLegacy)
  const base = CURRENCY_CATALOG[code]
  return {
    ...base,
    updatedAt: updatedAt
      ? typeof updatedAt === 'string'
        ? updatedAt
        : updatedAt.toISOString()
      : null,
  }
}

export function formatAppMoney(amount: number, codeOrLegacy: unknown = 'PKR', digits?: number) {
  const config = buildCurrencyConfig(codeOrLegacy)
  const value = Number(amount)
  const safe = Number.isFinite(value) ? value : 0
  const fractionDigits = digits ?? config.fractionDigits
  if (config.code === 'USD') {
    return safe.toLocaleString(config.locale, {
      style: 'currency',
      currency: 'USD',
      minimumFractionDigits: fractionDigits,
      maximumFractionDigits: fractionDigits,
    })
  }
  return `${config.symbol} ${safe.toLocaleString(config.locale, {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  })}`
}

export function invalidateCurrencyCache() {
  cache = null
}

export async function getActiveCurrencyConfig(force = false): Promise<CurrencyConfig> {
  if (!force && cache && Date.now() - cache.loadedAt < CACHE_TTL_MS) {
    return cache.config
  }
  const setting = await prisma.setting.findUnique({
    where: { id: 'default' },
    select: { currency: true },
  })
  const config = buildCurrencyConfig(setting?.currency ?? 'PKR', new Date())
  cache = { config, loadedAt: Date.now() }
  return config
}

export async function setActiveCurrencyCode(raw: unknown) {
  const code = normalizeCurrencyCode(raw)
  const setting = await prisma.setting.upsert({
    where: { id: 'default' },
    update: { currency: code },
    create: { id: 'default', currency: code },
    select: { currency: true },
  })
  invalidateCurrencyCache()
  const config = buildCurrencyConfig(setting.currency, new Date())
  cache = { config, loadedAt: Date.now() }
  return config
}
