import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildSafetyReply,
  isClinicalQuestion,
  isEmergencyQuestion,
  resolveAiProvider,
} from './aiAssistant.js'

test('clinical questions are detected for pharmacist redirect', () => {
  assert.equal(isClinicalQuestion('What dosage of Yakapsule should I take?'), true)
  assert.equal(isClinicalQuestion('Where is my order?'), false)
})

test('emergency phrases force urgent care messaging', () => {
  assert.equal(isEmergencyQuestion('I have severe chest pain'), true)
  const reply = buildSafetyReply('I have severe chest pain')
  assert.ok(reply)
  assert.equal(reply!.safety.emergency, true)
  assert.match(reply!.reply, /urgent medical/i)
})

test('clinical safety reply does not invent dosages', () => {
  const reply = buildSafetyReply('Can I take 2 tablets of ibuprofen for fever?')
  assert.ok(reply)
  assert.equal(reply!.safety.redirectedToPharmacist, true)
  assert.doesNotMatch(reply!.reply, /\b\d+\s*tablet/i)
  assert.match(reply!.reply, /pharmacist|doctor/i)
})

test('resolveAiProvider returns null without credentials', () => {
  const previousProvider = process.env.AI_PROVIDER
  const previousOpenAi = process.env.OPENAI_API_KEY
  const previousAiKey = process.env.AI_API_KEY
  delete process.env.AI_PROVIDER
  delete process.env.OPENAI_API_KEY
  delete process.env.AI_API_KEY
  try {
    assert.equal(resolveAiProvider(), null)
  } finally {
    if (previousProvider == null) delete process.env.AI_PROVIDER
    else process.env.AI_PROVIDER = previousProvider
    if (previousOpenAi == null) delete process.env.OPENAI_API_KEY
    else process.env.OPENAI_API_KEY = previousOpenAi
    if (previousAiKey == null) delete process.env.AI_API_KEY
    else process.env.AI_API_KEY = previousAiKey
  }
})
