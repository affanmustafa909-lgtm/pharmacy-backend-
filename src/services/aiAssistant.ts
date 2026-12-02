import { prisma } from '../lib/prisma.js'
import { money } from './money.js'

export type AiChatResult = {
  available: boolean
  provider: string | null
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
    inStock: boolean
    price: number
    rxRequired: boolean
  }[]
}

const CLINICAL_RE =
  /\b(dose|dosage|mg|tablet|capsule|side[- ]?effect|allerg|pregnan|interact|diagnos|prescrib|should i take|can i take|what (should|can) i take|symptom|fever|headache|pain|antibiotic|ibuprofen|paracetamol|yakapsule)\b/i

const EMERGENCY_RE =
  /\b(chest pain|can'?t breathe|cannot breathe|difficulty breathing|stroke|unconscious|suicid|overdose|severe bleeding|heart attack|anaphylaxis|choking)\b/i

export function isClinicalQuestion(text: string) {
  return CLINICAL_RE.test(text)
}

export function isEmergencyQuestion(text: string) {
  return EMERGENCY_RE.test(text)
}

export type AiProvider = {
  id: string
  /** Returns model text or throws. Never receives mobile-facing secrets. */
  complete(input: { system: string; user: string }): Promise<string>
}

/** Provider factory — returns null when no external key/provider is configured. */
export function resolveAiProvider(): AiProvider | null {
  const provider = (process.env.AI_PROVIDER || '').trim().toLowerCase()
  const openAiKey = (process.env.OPENAI_API_KEY || '').trim()
  const genericKey = (process.env.AI_API_KEY || '').trim()

  if ((provider === 'openai' || provider === '') && openAiKey) {
    return {
      id: 'openai',
      async complete() {
        // Deliberately not calling the network without an explicit approved integration test.
        // Presence of a key marks the provider as "configured" for availability checks;
        // live HTTP completion can be wired later without changing the mobile contract.
        throw new Error('OpenAI completion is not enabled in this environment yet')
      },
    }
  }

  if (provider && provider !== 'none' && genericKey) {
    return {
      id: provider,
      async complete() {
        throw new Error(`AI provider "${provider}" completion is not enabled yet`)
      },
    }
  }

  return null
}

export function buildSafetyReply(text: string): AiChatResult | null {
  if (isEmergencyQuestion(text)) {
    return {
      available: true,
      provider: 'safety',
      reply:
        'This may be an emergency. Stop using the app for medical guidance and seek urgent medical attention now (local emergency services / ER). A pharmacist chat is available in the app for non-emergency questions only.',
      safety: { clinical: true, emergency: true, redirectedToPharmacist: true },
    }
  }
  if (isClinicalQuestion(text)) {
    return {
      available: true,
      provider: 'safety',
      reply:
        'I can’t diagnose conditions or recommend dosages or prescriptions. Please talk to a Hera pharmacist in the app, or consult a doctor for clinical advice.',
      safety: { clinical: true, emergency: false, redirectedToPharmacist: true },
    }
  }
  return null
}

const SAFETY_SYSTEM = `You are Hera AI, a pharmacy shopping assistant.
Rules:
- Never diagnose, prescribe, or invent dosages or medication instructions.
- For clinical, dosage, side-effect, pregnancy, or interaction questions, tell the user to talk to a pharmacist or doctor.
- For emergency symptoms, tell the user to seek urgent medical care.
- Prefer factual catalog/order information when provided.
- Keep answers concise.`

async function findCatalogMatches(text: string, storeId?: string) {
  const q = text.trim()
  if (q.length < 2) return []
  const products = await prisma.product.findMany({
    where: {
      published: true,
      onlineSale: true,
      held: false,
      ...(storeId ? { storeId } : {}),
      OR: [
        { name: { contains: q, mode: 'insensitive' } },
        { brand: { contains: q, mode: 'insensitive' } },
        { genericName: { contains: q, mode: 'insensitive' } },
        { sku: { contains: q, mode: 'insensitive' } },
      ],
    },
    take: 5,
    orderBy: { name: 'asc' },
  })
  return products.map((product) => ({
    id: product.id,
    name: product.name,
    brand: product.brand,
    inStock: product.stock > 0,
    price: money(product.price),
    rxRequired: product.rxRequired,
  }))
}

async function summarizeOrders(customerId: string) {
  const count = await prisma.order.count({ where: { customerId } })
  const latest = await prisma.order.findFirst({
    where: { customerId },
    orderBy: { createdAt: 'desc' },
    select: { number: true, status: true, createdAt: true },
  })
  return { count, latest }
}

export async function chatWithAssistant(input: {
  customerId: string
  message: string
  storeId?: string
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

  const provider = resolveAiProvider()
  const wantsOrders = /\b(order|orders|track|delivery|pickup|receipt)\b/i.test(message)
  const products = await findCatalogMatches(message, input.storeId)
  const orderInfo = wantsOrders ? await summarizeOrders(input.customerId) : null

  if (!provider) {
    // No external AI key: do not invent assistant prose. Be explicit.
    let grounded = 'Hera AI is unavailable because no AI provider is configured on the server.'
    if (products.length) {
      grounded +=
        ' Meanwhile, matching catalog items: ' +
        products
          .map(
            (p) =>
              `${p.name} (${p.inStock ? `in stock, ${p.price.toFixed(2)}` : 'out of stock'}${
                p.rxRequired ? ', Rx required' : ''
              })`,
          )
          .join('; ') +
        '.'
    }
    if (orderInfo) {
      grounded += ` You have ${orderInfo.count} order(s) on file${
        orderInfo.latest ? `; latest ${orderInfo.latest.number} is ${orderInfo.latest.status}` : ''
      }.`
    }
    grounded += ' For medicine advice, use Talk to pharmacist.'
    return {
      available: false,
      provider: null,
      reply: grounded,
      safety: { clinical: false, emergency: false, redirectedToPharmacist: false },
      products: products.length ? products : undefined,
    }
  }

  try {
    const contextBits = [
      products.length
        ? `Catalog matches: ${products
            .map((p) => `${p.name} / ${p.brand} / stock=${p.inStock} / price=${p.price} / rx=${p.rxRequired}`)
            .join(' | ')}`
        : 'No catalog matches.',
      orderInfo
        ? `Customer orders: count=${orderInfo.count}${
            orderInfo.latest
              ? `, latest=${orderInfo.latest.number} status=${orderInfo.latest.status}`
              : ''
          }`
        : '',
    ]
      .filter(Boolean)
      .join('\n')

    const reply = await provider.complete({
      system: SAFETY_SYSTEM,
      user: `${message}\n\nContext:\n${contextBits}`,
    })
    return {
      available: true,
      provider: provider.id,
      reply: reply.trim() || 'I could not generate a reply. Please try again or talk to a pharmacist.',
      safety: { clinical: false, emergency: false, redirectedToPharmacist: false },
      products: products.length ? products : undefined,
    }
  } catch {
    return {
      available: false,
      provider: provider.id,
      reply:
        'Hera AI is configured but not reachable right now. Please try again later, or talk to a pharmacist for help.',
      safety: { clinical: false, emergency: false, redirectedToPharmacist: false },
      products: products.length ? products : undefined,
    }
  }
}
