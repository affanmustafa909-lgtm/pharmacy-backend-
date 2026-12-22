import assert from 'node:assert/strict'
import test from 'node:test'
import { prisma } from '../lib/prisma.js'
import {
  buildLocalAssistantReply,
  buildSafetyReply,
  chatWithAssistant,
  createGeminiChatProvider,
  detectLanguageHint,
  extractCatalogSearchTerms,
  isClinicalQuestion,
  isEmergencyQuestion,
  resolveAiProvider,
  type GeminiChatClient,
} from './aiAssistant.js'

test('clinical questions are detected for pharmacist redirect', () => {
  assert.equal(isClinicalQuestion('What dosage of Yakapsule should I take?'), true)
  assert.equal(isClinicalQuestion('Where is my order?'), false)
  assert.equal(isClinicalQuestion('Bukhar ke liye kitni goli khau?'), true)
})

test('emergency phrases force urgent care messaging', () => {
  assert.equal(isEmergencyQuestion('I have severe chest pain'), true)
  const reply = buildSafetyReply('I have severe chest pain')
  assert.ok(reply)
  assert.equal(reply!.safety.emergency, true)
  assert.match(reply!.reply, /urgent medical/i)
})

test('clinical safety reply does not invent dosages and supports Urdu/Roman Urdu', () => {
  const enReply = buildSafetyReply('Can I take 2 tablets of ibuprofen for fever?')
  assert.ok(enReply)
  assert.equal(enReply!.safety.redirectedToPharmacist, true)
  assert.doesNotMatch(enReply!.reply, /\b\d+\s*tablet/i)
  assert.match(enReply!.reply, /pharmacist|doctor/i)

  const romanReply = buildSafetyReply('Mujhe bukhar hai kitni goli leni chahiye?')
  assert.ok(romanReply)
  assert.equal(romanReply!.safety.redirectedToPharmacist, true)
  assert.match(romanReply!.reply, /pharmacist|doctor/i)

  assert.equal(detectLanguageHint('پیناڈول دستیاب ہے؟'), 'urdu')
  assert.equal(detectLanguageHint('Mera order kahan hai?'), 'roman_urdu')
})

test('resolveAiProvider returns null without credentials', () => {
  const prev = {
    AI_PROVIDER: process.env.AI_PROVIDER,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    AI_API_KEY: process.env.AI_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
  }
  delete process.env.AI_PROVIDER
  delete process.env.OPENAI_API_KEY
  delete process.env.AI_API_KEY
  delete process.env.GEMINI_API_KEY
  delete process.env.GOOGLE_API_KEY
  try {
    assert.equal(resolveAiProvider(), null)
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v == null) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('resolveAiProvider returns gemini when GEMINI_API_KEY is set and openai when configured', () => {
  const prev = {
    AI_PROVIDER: process.env.AI_PROVIDER,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    AI_API_KEY: process.env.AI_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
  }
  delete process.env.AI_PROVIDER
  delete process.env.OPENAI_API_KEY
  delete process.env.AI_API_KEY
  process.env.GEMINI_API_KEY = 'AIza-test-not-real'
  try {
    const gemini = resolveAiProvider()
    assert.ok(gemini)
    assert.equal(gemini!.id, 'gemini')

    process.env.AI_PROVIDER = 'openai'
    process.env.OPENAI_API_KEY = 'sk-test-not-real'
    const openai = resolveAiProvider()
    assert.ok(openai)
    assert.equal(openai!.id, 'openai')
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v == null) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('local assistant replies without inventing dosages', () => {
  const reply = buildLocalAssistantReply({
    message: 'Hello',
    products: [],
    orderInfo: null,
  })
  assert.match(reply, /shopping help|catalog|order/i)
  assert.doesNotMatch(reply, /\b\d+\s*tablet/i)
  assert.doesNotMatch(reply, /not configured/i)
})

test('extractCatalogSearchTerms strips stop words and keeps medicine terms', () => {
  const terms = extractCatalogSearchTerms('Do you have Panadol 500mg available?')
  assert.ok(terms.includes('panadol'))
  assert.ok(!terms.includes('do'))
  assert.ok(!terms.includes('available'))
})

test('Gemini chat provider handles conversation history, Roman Urdu, and error states cleanly', async () => {
  let capturedContents: unknown = null
  const mockClient: GeminiChatClient = {
    async generateContent(params) {
      capturedContents = params.contents
      return { text: 'Ji haan, Hera catalog mein yeh dawai mojood hai.' }
    },
  }
  const provider = createGeminiChatProvider('test-key', { model: 'gemini-3.6-flash', client: mockClient })
  const text = await provider.complete({
    system: 'System prompt',
    user: 'Iski price kya hai?',
    history: [
      { role: 'user', text: 'Panadol hai?' },
      { role: 'assistant', text: 'Haan, Panadol catalog mein mojood hai.' },
    ],
  })
  assert.match(text, /catalog/i)
  assert.ok(Array.isArray(capturedContents))
  assert.equal((capturedContents as unknown[]).length, 3)

  // Timeout / error handling
  const slowClient: GeminiChatClient = {
    async generateContent() {
      await new Promise((r) => setTimeout(r, 120))
      return { text: 'late' }
    },
  }
  const timeoutProvider = createGeminiChatProvider('test-key', {
    client: slowClient,
    timeoutMs: 25,
  })
  await assert.rejects(() => timeoutProvider.complete({ system: 's', user: 'hi' }), /gemini_timeout/)

  const rateLimitClient: GeminiChatClient = {
    async generateContent() {
      const err = new Error('429 RESOURCE_EXHAUSTED') as Error & { status?: number }
      err.status = 429
      throw err
    },
  }
  const failResult = await chatWithAssistant({
    customerId: 'non-existent-customer',
    message: 'Hello Hera',
    providerOverride: createGeminiChatProvider('test-key', { client: rateLimitClient }),
  })
  assert.equal(failResult.available, false)
  assert.equal(failResult.errorCode, 'rate_limited')
  assert.doesNotMatch(failResult.reply, /test-key|RESOURCE_EXHAUSTED/i)
})

test('chatWithAssistant uses real catalog & isolated authenticated orders', async () => {
  const sampleProduct = await prisma.product.findFirst({
    where: { published: true, onlineSale: true, held: false },
    select: { id: true, name: true },
  })
  const sampleOrder = await prisma.order.findFirst({
    select: { customerId: true, number: true },
  })

  let capturedPrompt = ''
  const mockProvider = createGeminiChatProvider('test-key', {
    client: {
      async generateContent(params) {
        const list = params.contents as Array<{ parts: Array<{ text: string }> }>
        capturedPrompt = list[list.length - 1]?.parts[0]?.text || ''
        return { text: 'Checked real Hera catalog and order data.' }
      },
    },
  })

  if (sampleProduct) {
    const res = await chatWithAssistant({
      customerId: sampleOrder?.customerId || 'cust-none',
      message: `Check ${sampleProduct.name}`,
      providerOverride: mockProvider,
    })
    assert.equal(res.available, true)
    assert.equal(res.provider, 'gemini')
    assert.ok(res.products && res.products.some((p) => p.id === sampleProduct.id))
  }

  // Unavailable medicine check
  const missingRes = await chatWithAssistant({
    customerId: 'cust-none',
    message: 'Check ZZZNonExistentMedicine999',
    providerOverride: mockProvider,
  })
  assert.equal(missingRes.available, true)
  assert.equal(missingRes.products, undefined)
  assert.match(capturedPrompt, /Catalog matches: None found/i)

  // Cross-customer order isolation check
  if (sampleOrder) {
    await chatWithAssistant({
      customerId: 'different-customer-id-xyz',
      message: 'Where is my order?',
      providerOverride: mockProvider,
    })
    assert.doesNotMatch(capturedPrompt, new RegExp(sampleOrder.number))
  }
})
