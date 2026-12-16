import { GoogleGenAI } from '@google/genai'
import { prisma } from '../lib/prisma.js'
import { money } from './money.js'

export type AiChatHistoryTurn = {
  role: 'user' | 'assistant'
  text: string
}

export type AiChatResult = {
  available: boolean
  provider: string | null
  model?: string
  errorCode?: string
  reply: string
  safety: {
    clinical: boolean
    emergency: boolean
    redirectedToPharmacist: boolean
  }
  products?: {
    id: string
    name: string
    brand: string
    genericName?: string
    strength?: string
    storeId?: string
    storeName?: string
    inStock: boolean
    price: number
    rxRequired: boolean
  }[]
}

const CLINICAL_RE =
  /\b(dose|dosage|mg|tablet|tablets|capsule|side[- ]?effect|allerg|pregnan|breastfeed|interact|diagnos|prescrib|should i take|can i take|what (should|can) i take|how many (pills|tablets|capsules)|symptom|fever|headache|pain|antibiotic|yakapsule|kitni goli|kitna dose|khurak|khorak|bukhar|dard|hamal|bachay|bacchon)\b|خوراک|کتنی گولی|حمل|بخار|درد/i

const EMERGENCY_RE =
  /\b(chest pain|can'?t breathe|cannot breathe|difficulty breathing|stroke|unconscious|suicid|overdose|severe bleeding|heart attack|anaphylaxis|choking|seene mein dard|saans nahi|behosh)\b|سینے میں درد|سانس نہیں|بے ہوش/i

const URDU_SCRIPT_RE = /[\u0600-\u06FF]/
const ROMAN_URDU_RE =
  /\b(kya|kia|hai|hain|ho|nahi|nhi|nh|chahiye|chahye|batao|btain|batain|milegi|mil|sakta|sakti|mera|meri|mere|kahan|pohancha|dawai|dawa|dard|bukhar|shukriya|salam|assalam|aap|tum|kaise|kitne|kitna|ki|ka|ko|se|mein|mn|par|pe)\b/i

export function detectLanguageHint(text: string): 'urdu' | 'roman_urdu' | 'english' {
  if (URDU_SCRIPT_RE.test(text)) return 'urdu'
  if (ROMAN_URDU_RE.test(text)) return 'roman_urdu'
  return 'english'
}

export function isClinicalQuestion(text: string) {
  return CLINICAL_RE.test(text)
}

export function isEmergencyQuestion(text: string) {
  return EMERGENCY_RE.test(text)
}

export type GeminiChatClient = {
  generateContent(params: {
    model: string
    contents: unknown
    config?: Record<string, unknown>
  }): Promise<{ text?: string | null }>
}

export type AiProvider = {
  id: string
  model?: string
  /** Returns model text or throws. Never receives mobile-facing secrets. */
  complete(input: { system: string; user: string; history?: AiChatHistoryTurn[] }): Promise<string>
}

function getGeminiApiKey() {
  return (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim()
}

export function getGeminiChatModel() {
  return (process.env.GEMINI_MODEL || 'gemini-3.6-flash').trim() || 'gemini-3.6-flash'
}

function getGeminiTimeoutMs() {
  const ms = Number(process.env.GEMINI_TIMEOUT_MS ?? 30000)
  return Number.isFinite(ms) && ms >= 2000 ? ms : 30000
}

export function createGeminiChatProvider(
  apiKey: string,
  options?: { model?: string; client?: GeminiChatClient; timeoutMs?: number },
): AiProvider {
  const model = (options?.model || getGeminiChatModel()).trim() || 'gemini-3.6-flash'
  const timeoutMs = options?.timeoutMs ?? getGeminiTimeoutMs()
  const client: GeminiChatClient =
    options?.client ?? (new GoogleGenAI({ apiKey }).models as unknown as GeminiChatClient)

  return {
    id: 'gemini',
    model,
    async complete({ system, user, history = [] }) {
      const contents = [
        ...history.slice(-10).map((turn) => ({
          role: turn.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: turn.text }],
        })),
        {
          role: 'user',
          parts: [{ text: user }],
        },
      ]

      const requestPromise = client.generateContent({
        model,
        contents,
        config: {
          systemInstruction: system,
          temperature: 0.25,
          maxOutputTokens: 500,
          thinkingConfig: { thinkingBudget: 0 },
        },
      })

      let timer: NodeJS.Timeout | undefined
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('gemini_timeout')), timeoutMs)
      })

      try {
        const response = await Promise.race([requestPromise, timeoutPromise])
        const text = response?.text?.trim()
        if (!text) throw new Error('gemini_empty_response')
        return text
      } finally {
        if (timer) clearTimeout(timer)
      }
    },
  }
}

function createOpenAiProvider(apiKey: string): AiProvider {
  const model = (process.env.OPENAI_MODEL || 'gpt-4o-mini').trim() || 'gpt-4o-mini'
  return {
    id: 'openai',
    model,
    async complete({ system, user, history = [] }) {
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          temperature: 0.2,
          max_tokens: 450,
          messages: [
            { role: 'system', content: system },
            ...history.slice(-10).map((turn) => ({
              role: turn.role,
              content: turn.text,
            })),
            { role: 'user', content: user },
          ],
        }),
      })
      if (!response.ok) {
        throw new Error(`openai_http_${response.status}`)
      }
      const data = (await response.json()) as {
        choices?: { message?: { content?: string | null } }[]
      }
      const text = data.choices?.[0]?.message?.content?.trim()
      if (!text) throw new Error('openai_empty')
      return text
    },
  }
}

/**
 * Resolves the active AI chat provider:
 * - Gemini when GEMINI_API_KEY (or GOOGLE_API_KEY) is set and AI_PROVIDER is 'gemini' or unset.
 * - OpenAI when OPENAI_API_KEY (or AI_API_KEY with AI_PROVIDER=openai) is set.
 * - null when AI_PROVIDER=none or no credentials are configured.
 */
export function resolveAiProvider(): AiProvider | null {
  const provider = (process.env.AI_PROVIDER || '').trim().toLowerCase()
  if (provider === 'none') return null

  const geminiKey = getGeminiApiKey()
  if ((provider === 'gemini' || provider === '') && geminiKey) {
    return createGeminiChatProvider(geminiKey)
  }

  const openAiKey = (process.env.OPENAI_API_KEY || '').trim()
  const genericKey = (process.env.AI_API_KEY || '').trim()
  const key = openAiKey || (provider === 'openai' ? genericKey : '')

  if ((provider === 'openai' || provider === '') && key) {
    return createOpenAiProvider(key)
  }
  return null
}

function classifyChatProviderError(err: unknown): { code: string; message: string } {
  const raw = err instanceof Error ? err.message : String(err || '')
  const lower = raw.toLowerCase()
  const status =
    err && typeof err === 'object' && 'status' in err ? Number((err as { status?: unknown }).status) : 0

  if (lower.includes('timeout') || lower.includes('aborted')) {
    return {
      code: 'timeout',
      message: 'Hera AI took too long to respond. Please tap Retry, or use Talk to pharmacist.',
    }
  }
  if (
    status === 401 ||
    status === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('invalid api key') ||
    lower.includes('permission_denied')
  ) {
    return {
      code: 'invalid_api_key',
      message: 'Hera AI is temporarily unavailable right now. Please try again later or talk to a pharmacist.',
    }
  }
  if (status === 429 || lower.includes('resource_exhausted') || lower.includes('quota')) {
    return {
      code: 'rate_limited',
      message: 'Hera AI is busy right now. Please wait a moment and tap Retry, or talk to a pharmacist.',
    }
  }
  if (lower.includes('empty')) {
    return {
      code: 'empty_response',
      message: 'Hera AI could not generate a response. Please tap Retry or rephrase your question.',
    }
  }
  return {
    code: 'unavailable',
    message: 'Hera AI is temporarily unreachable. Please tap Retry, or use Talk to pharmacist.',
  }
}

export function buildSafetyReply(text: string): AiChatResult | null {
  const lang = detectLanguageHint(text)
  if (isEmergencyQuestion(text)) {
    const reply =
      lang === 'urdu'
        ? 'یہ ہنگامی صورتحال ہو سکتی ہے۔ براہ کرم فوراً قریبی ایمرجنسی یا ڈاکٹر سے رجوع کریں۔ غیر ہنگامی سوالات کے لیے آپ ایپ میں فارماسسٹ سے بات کر سکتے ہیں۔'
        : lang === 'roman_urdu'
          ? 'Yeh emergency ho sakti hai. Barah-e-karam foran qareebi hospital / emergency services se rabta karein. Non-emergency madad ke liye aap Talk to pharmacist use kar sakte hain.'
          : 'This may be an emergency. Stop using the app for medical guidance and seek urgent medical attention now (local emergency services / ER). A pharmacist chat is available in the app for non-emergency questions only.'
    return {
      available: true,
      provider: 'safety',
      reply,
      safety: { clinical: true, emergency: true, redirectedToPharmacist: true },
    }
  }
  if (isClinicalQuestion(text)) {
    const reply =
      lang === 'urdu'
        ? 'میں بیماری کی تشخیص یا دوا کی مقدار (ڈوز) تجویز نہیں کر سکتا۔ براہ کرم مستند مشورے کے لیے ایپ میں فارماسسٹ (Talk to pharmacist) یا ڈاکٹر سے رابطہ کریں۔'
        : lang === 'roman_urdu'
          ? 'Main bimari ki tashkhees ya dawai ki dose tajweez nahi kar sakta. Sahi mashwaray ke liye barah-e-karam Talk to pharmacist ya doctor se rabta karein.'
          : 'I can’t diagnose conditions or recommend dosages or prescriptions. Please talk to a Hera pharmacist in the app, or consult a doctor for clinical advice.'
    return {
      available: true,
      provider: 'safety',
      reply,
      safety: { clinical: true, emergency: false, redirectedToPharmacist: true },
    }
  }
  return null
}

const SAFETY_SYSTEM = `You are Hera AI, Hera Pharmacy's friendly shopping & general pharmacy assistant.
Capabilities:
- Explain general medicine information (common uses, dosage forms, strengths, packaging labels, and when pharmacist verification is needed).
- Help customers find real medicines in Hera's catalog and check store availability & prices using ONLY the provided Catalog context.
- Help authenticated customers check their order status using ONLY the provided Customer Orders context.
- Guide customers on using Hera Pharmacy (browsing, scanning medicines/prescriptions, cart, checkout, delivery, store selection, pharmacist chat).

Strict Rules:
1. Language: Understand English, Urdu (اردو), and Roman Urdu. Always reply in the same language/script the customer used.
2. Medical Safety: You are NOT a doctor. Never diagnose medical conditions, never prescribe medicines, and never recommend or change dosages. For dosage, interactions, pregnancy, children, allergies, or serious symptoms, advise talking to a qualified pharmacist ("Talk to pharmacist") or doctor.
3. Truthfulness: NEVER invent medicine names, prices, stock, stores, or order statuses/delivery ETAs. If a medicine is not in the provided catalog context, clearly say it was not found or is unavailable in Hera's catalog.
4. Verification clarity: Never claim AI has verified a medicine. Clearly distinguish general AI info from pharmacist-verified catalog/prescription records.
5. Keep replies concise, warm, and easy to read on mobile.`

type CatalogProduct = NonNullable<AiChatResult['products']>[number]

const SEARCH_STOP_WORDS = new Set([
  'do', 'you', 'have', 'is', 'are', 'the', 'a', 'an', 'in', 'at', 'on', 'for', 'of', 'to', 'me',
  'my', 'what', 'which', 'where', 'how', 'much', 'price', 'cost', 'stock', 'available', 'availability',
  'medicine', 'medicines', 'tablet', 'tablets', 'syrup', 'capsule', 'check', 'find', 'search', 'buy',
  'order', 'orders', 'please', 'pls', 'can', 'i', 'get', 'tell', 'about', 'this', 'that', 'store',
  'kya', 'kia', 'hai', 'hain', 'ho', 'aap', 'ke', 'paas', 'mil', 'milegi', 'jayegi', 'chahiye',
  'batao', 'batain', 'btain', 'dawai', 'dawa', 'ki', 'ka', 'ko', 'se', 'mein', 'mn', 'rate', 'qeemat',
])

export function extractCatalogSearchTerms(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length >= 2 && !SEARCH_STOP_WORDS.has(w))
  return Array.from(new Set(cleaned)).slice(0, 4)
}

async function findCatalogMatches(text: string, storeId?: string): Promise<CatalogProduct[]> {
  const raw = text.trim()
  if (raw.length < 2) return []
  const terms = extractCatalogSearchTerms(raw)
  const queries = terms.length ? terms : [raw]

  const products = await prisma.product.findMany({
    where: {
      published: true,
      onlineSale: true,
      held: false,
      ...(storeId ? { storeId } : {}),
      OR: queries.flatMap((q) => [
        { name: { contains: q, mode: 'insensitive' as const } },
        { brand: { contains: q, mode: 'insensitive' as const } },
        { genericName: { contains: q, mode: 'insensitive' as const } },
        { sku: { contains: q, mode: 'insensitive' as const } },
      ]),
    },
    include: {
      store: { select: { id: true, name: true } },
    },
    take: 5,
    orderBy: [{ stock: 'desc' }, { name: 'asc' }],
  })

  return products.map((product) => ({
    id: product.id,
    name: product.name,
    brand: product.brand,
    genericName: product.genericName || undefined,
    strength: product.strength || undefined,
    storeId: product.storeId,
    storeName: product.store?.name,
    inStock: product.stock > 0,
    price: money(product.price),
    rxRequired: product.rxRequired,
  }))
}

async function summarizeOrders(customerId: string) {
  const count = await prisma.order.count({ where: { customerId } })
  const recent = await prisma.order.findMany({
    where: { customerId },
    orderBy: { createdAt: 'desc' },
    take: 3,
    select: {
      number: true,
      status: true,
      deliveryType: true,
      total: true,
      createdAt: true,
      store: { select: { name: true } },
    },
  })
  return {
    count,
    latest: recent[0] ?? null,
    recent,
  }
}

function formatProductLine(p: CatalogProduct) {
  return `${p.name}${p.storeName ? ` @ ${p.storeName}` : ''} (${
    p.inStock ? `in stock, PKR ${p.price.toFixed(2)}` : 'out of stock'
  }${p.rxRequired ? ', Rx required' : ''})`
}

/** Catalog/order grounded replies when no live LLM is configured. */
export function buildLocalAssistantReply(input: {
  message: string
  products: CatalogProduct[]
  orderInfo: Awaited<ReturnType<typeof summarizeOrders>> | null
}) {
  const { message, products, orderInfo } = input
  const greeting = /^(hi|hello|hey|salam|assalam|hola)\b/i.test(message)
  const parts: string[] = []

  if (greeting) {
    parts.push(
      'Hi — I’m Hera AI shopping help. Ask for a product or brand name, stock/price, or your order status. For dosages or symptoms, use Talk to pharmacist.',
    )
  }

  if (products.length) {
    parts.push(
      'Matching catalog items: ' + products.map(formatProductLine).join('; ') + '.',
    )
  } else if (!greeting && message.length >= 2) {
    parts.push(
      'No catalog matches for that text. Try a shorter product, brand, or SKU name from this pharmacy.',
    )
  }

  if (orderInfo) {
    parts.push(
      `You have ${orderInfo.count} order(s) on file${
        orderInfo.latest ? `; latest ${orderInfo.latest.number} is ${orderInfo.latest.status}` : ''
      }.`,
    )
  }

  if (!parts.length) {
    parts.push(
      'I can help with catalog search and order questions. I can’t diagnose or suggest dosages — use Talk to pharmacist for clinical advice.',
    )
  }

  return parts.join(' ')
}

export async function chatWithAssistant(input: {
  customerId: string
  message: string
  storeId?: string
  history?: AiChatHistoryTurn[]
  providerOverride?: AiProvider | null
}): Promise<AiChatResult> {
  const message = input.message.trim()
  if (!message) {
    return {
      available: false,
      provider: null,
      reply: 'Type a question to get started.',
      safety: { clinical: false, emergency: false, redirectedToPharmacist: false },
    }
  }

  const safety = buildSafetyReply(message)
  if (safety) return safety

  const provider = input.providerOverride !== undefined ? input.providerOverride : resolveAiProvider()
  const wantsOrders =
    /\b(order|orders|track|delivery|pickup|receipt|status|kahan|pohancha)\b|آرڈر/i.test(message)

  const [products, orderInfo, store] = await Promise.all([
    findCatalogMatches(message, input.storeId),
    wantsOrders ? summarizeOrders(input.customerId) : Promise.resolve(null),
    input.storeId
      ? prisma.store.findUnique({
          where: { id: input.storeId },
          select: { id: true, name: true, address: true },
        })
      : Promise.resolve(null),
  ])

  if (!provider) {
    return {
      available: true,
      provider: 'local',
      reply: buildLocalAssistantReply({ message, products, orderInfo }),
      safety: { clinical: false, emergency: false, redirectedToPharmacist: false },
      products: products.length ? products : undefined,
    }
  }

  try {
    const contextBits = [
      store ? `Selected pharmacy store: ${store.name} (${store.address})` : 'No specific store selected (searching across active stores).',
      products.length
        ? `Catalog matches:\n${products
            .map(
              (p) =>
                `- ${p.name} | brand=${p.brand || '—'} | generic=${p.genericName || '—'} | strength=${p.strength || '—'} | store=${p.storeName || '—'} | inStock=${p.inStock} | price=PKR ${p.price.toFixed(2)} | rxRequired=${p.rxRequired}`,
            )
            .join('\n')}`
        : 'Catalog matches: None found for this query.',
      orderInfo
        ? `Authenticated customer orders (count=${orderInfo.count}):\n${
            orderInfo.recent.length
              ? orderInfo.recent
                  .map(
                    (o) =>
                      `- ${o.number}: status=${o.status}, type=${o.deliveryType}, total=PKR ${money(o.total).toFixed(2)}, store=${o.store?.name || '—'}`,
                  )
                  .join('\n')
              : 'No orders placed yet.'
          }`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n')

    const reply = await provider.complete({
      system: SAFETY_SYSTEM,
      user: `Customer message: ${message}\n\nGrounded Hera Backend Context:\n${contextBits}`,
      history: input.history,
    })

    return {
      available: true,
      provider: provider.id,
      model: provider.model,
      reply: reply.trim() || 'I could not generate a reply. Please try again or talk to a pharmacist.',
      safety: { clinical: false, emergency: false, redirectedToPharmacist: false },
      products: products.length ? products : undefined,
    }
  } catch (err) {
    const classified = classifyChatProviderError(err)
    return {
      available: false,
      provider: provider.id,
      model: provider.model,
      errorCode: classified.code,
      reply: classified.message,
      safety: { clinical: false, emergency: false, redirectedToPharmacist: false },
      products: products.length ? products : undefined,
    }
  }
}
