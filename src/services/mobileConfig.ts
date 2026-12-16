import {
  buildCurrencyConfig,
  normalizeCurrency,
  normalizeCurrencyCode,
  type AppCurrency,
  type CurrencyConfig,
} from './currency.js'

export type MobileQuickAction = {
  id: string
  label: string
  icon: string
  href: string
}

export type MobileDeliveryOption = {
  id: 'standard' | 'express' | 'pickup'
  title: string
  eta: string
  priceLabel: string
  highlighted?: boolean
}

export type MobilePaymentMethod = {
  id: string
  type: 'apple_pay' | 'card' | 'debit_card' | 'credit_card' | 'cod' | 'other'
  label: string
  detail?: string
}

export type MobileAiMessage = {
  id: string
  role: 'assistant' | 'user'
  text: string
}

export type MobileHealthTip = {
  id: string
  title: string
  body: string
  icon: string
}

export type MobileConfig = {
  heroLight: string
  heroBold: string
  /** Legacy symbol token for older app builds. Prefer currencyConfig.code. */
  currency: AppCurrency
  currencyCode: 'PKR' | 'USD'
  currencyConfig: CurrencyConfig
  quickActions: MobileQuickAction[]
  deliveryOptions: MobileDeliveryOption[]
  paymentMethods: MobilePaymentMethod[]
  aiMessages: MobileAiMessage[]
  healthTips: MobileHealthTip[]
  tracking: {
    riderName: string
    expressEtaMinutes: number
    standardEtaMinutes: number
    pickupEtaMinutes: number
    defaultDistanceKm: number
  }
}

export const DEFAULT_MOBILE_CONFIG: MobileConfig = {
  heroLight: 'Find Your',
  heroBold: 'Medicines Fast',
  currency: 'Rs',
  currencyCode: 'PKR',
  currencyConfig: buildCurrencyConfig('PKR'),
  quickActions: [
    { id: 'upload', label: 'Upload', icon: 'camera-outline', href: '/scan' },
    { id: 'order', label: 'Order', icon: 'bag-outline', href: '/(tabs)/cart' },
    { id: 'pharmacy', label: 'Pharmacy', icon: 'location-outline', href: '/pharmacies' },
    { id: 'reminder', label: 'Reminder', icon: 'time-outline', href: '/reminders' },
    { id: 'rx', label: 'Rx History', icon: 'document-text-outline', href: '/prescriptions' },
    { id: 'favorites', label: 'Favorites', icon: 'heart-outline', href: '/favorites' },
  ],
  deliveryOptions: [
    { id: 'standard', title: 'Standard', eta: '45-60 min', priceLabel: 'From charges' },
    { id: 'express', title: 'Express', eta: '20-30 min', priceLabel: 'From charges', highlighted: true },
    { id: 'pickup', title: 'Store Pickup', eta: 'Ready in 30-45 min', priceLabel: 'Free' },
  ],
  paymentMethods: [
    { id: 'cod', type: 'cod', label: 'Cash on Delivery' },
    { id: 'debit', type: 'debit_card', label: 'Debit Card' },
    { id: 'credit', type: 'credit_card', label: 'Credit Card' },  ],
  aiMessages: [
    {
      id: 'm1',
      role: 'assistant',
      text: 'Hi — I’m Hera AI shopping help. I can help with catalog search and order questions. I cannot diagnose, prescribe, or suggest dosages.',
    },
    {
      id: 'm2',
      role: 'user',
      text: 'Can you find calcium supplements in this pharmacy?',
    },
    {
      id: 'm3',
      role: 'assistant',
      text: 'I can search this pharmacy’s catalog for matching products. For medical advice, dosages, or side effects, please use Pharmacist Chat or speak with a doctor.',
    },
  ],
  healthTips: [
    {
      id: 'hydrate',
      title: 'Stay hydrated',
      body: 'Drink water regularly, especially when taking medicines that need food or fluids.',
      icon: 'water-outline',
    },
    {
      id: 'rx-safety',
      title: 'Rx safety first',
      body: 'Never share prescription medicines. Upload your Rx so a pharmacist can verify it.',
      icon: 'shield-checkmark-outline',
    },
    {
      id: 'reminders',
      title: 'Never miss a dose',
      body: 'Set refill and dose reminders so chronic medicines stay on schedule.',
      icon: 'alarm-outline',
    },
  ],
  tracking: {
    riderName: 'Alex',
    expressEtaMinutes: 25,
    standardEtaMinutes: 45,
    pickupEtaMinutes: 40,
    defaultDistanceKm: 2.4,
  },
}

function normalizePaymentMethods(raw: unknown): MobilePaymentMethod[] {
  const list = Array.isArray(raw) ? (raw as MobilePaymentMethod[]) : []
  const hasSimCards = list.some(
    (method) =>
      method?.type === 'debit_card' ||
      method?.type === 'credit_card' ||
      (method?.type === 'card' && /test/i.test(String(method.detail ?? ''))),
  )

  // Replace legacy Apple Pay / saved Visa configs with debit + credit + COD.
  if (!list.length || !hasSimCards) {
    return DEFAULT_MOBILE_CONFIG.paymentMethods
  }

  const cleaned = list
    .filter((method) => method && method.type !== 'apple_pay')
    .map((method) => {
      if (method.type === 'card' && !/test/i.test(String(method.detail ?? ''))) {
        return {
          ...method,
          type: 'debit_card' as const,
          label: method.label?.trim() || 'Debit Card',
          detail: undefined,
        }
      }
      if (method.type === 'debit_card' || method.type === 'credit_card') {
        const detail = method.detail?.trim()
        return {
          ...method,
          detail: detail && !/test\s*mode/i.test(detail) ? detail : undefined,
        }
      }
      return method
    })

  const withCod = cleaned.some((method) => method.type === 'cod' || method.id === 'cod')
    ? cleaned
    : [{ id: 'cod', type: 'cod' as const, label: 'Cash on Delivery' }, ...cleaned]

  const hasDebit = withCod.some((method) => method.type === 'debit_card' || method.id === 'debit')
  const hasCredit = withCod.some((method) => method.type === 'credit_card' || method.id === 'credit')
  const next = [...withCod]

  if (!hasDebit) next.push({ id: 'debit', type: 'debit_card', label: 'Debit Card' })
  if (!hasCredit) next.push({ id: 'credit', type: 'credit_card', label: 'Credit Card' })
  return next
}

/** Drop legacy demo threads that invent dosages / solicit clinical questions. */
function sanitizeAiMessages(raw: unknown): MobileAiMessage[] {
  const list = Array.isArray(raw) ? (raw as MobileAiMessage[]) : []
  if (!list.length) return DEFAULT_MOBILE_CONFIG.aiMessages
  const unsafe = list.some((message) =>
    /\b(commonly recommended|what should i take|side effects|1 tablet|times a day)\b/i.test(
      String(message?.text ?? ''),
    ),
  )
  return unsafe ? DEFAULT_MOBILE_CONFIG.aiMessages : list
}

export function normalizeMobileConfig(raw: unknown, currencyOverride?: unknown): MobileConfig {
  const currencyConfig = buildCurrencyConfig(currencyOverride ?? 'PKR')
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ...DEFAULT_MOBILE_CONFIG,
      currency: normalizeCurrency(currencyConfig.code),
      currencyCode: currencyConfig.code,
      currencyConfig,
    }
  }

  const value = raw as Partial<MobileConfig> & { currency?: unknown; currencyCode?: unknown }
  const resolved = buildCurrencyConfig(
    currencyOverride ?? value.currencyCode ?? value.currency ?? currencyConfig.code,
  )

  return {
    heroLight: value.heroLight?.trim() || DEFAULT_MOBILE_CONFIG.heroLight,
    heroBold: value.heroBold?.trim() || DEFAULT_MOBILE_CONFIG.heroBold,
    currency: normalizeCurrency(resolved.code),
    currencyCode: normalizeCurrencyCode(resolved.code),
    currencyConfig: resolved,
    quickActions: Array.isArray(value.quickActions) && value.quickActions.length
      ? value.quickActions
      : DEFAULT_MOBILE_CONFIG.quickActions,
    deliveryOptions: Array.isArray(value.deliveryOptions) && value.deliveryOptions.length
      ? value.deliveryOptions
      : DEFAULT_MOBILE_CONFIG.deliveryOptions,
    paymentMethods: normalizePaymentMethods(value.paymentMethods),
    aiMessages: sanitizeAiMessages(value.aiMessages),
    healthTips: Array.isArray(value.healthTips) && value.healthTips.length
      ? value.healthTips
      : DEFAULT_MOBILE_CONFIG.healthTips,
    tracking: {
      riderName: value.tracking?.riderName?.trim() || DEFAULT_MOBILE_CONFIG.tracking.riderName,
      expressEtaMinutes: Number(value.tracking?.expressEtaMinutes) || DEFAULT_MOBILE_CONFIG.tracking.expressEtaMinutes,
      standardEtaMinutes: Number(value.tracking?.standardEtaMinutes) || DEFAULT_MOBILE_CONFIG.tracking.standardEtaMinutes,
      pickupEtaMinutes: Number(value.tracking?.pickupEtaMinutes) || DEFAULT_MOBILE_CONFIG.tracking.pickupEtaMinutes,
      defaultDistanceKm: Number(value.tracking?.defaultDistanceKm) || DEFAULT_MOBILE_CONFIG.tracking.defaultDistanceKm,
    },
  }
}