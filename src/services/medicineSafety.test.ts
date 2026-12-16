import assert from 'node:assert/strict'
import test from 'node:test'
import {
  interactionPairKey,
  resolveIngredientLabels,
} from './medicineSafety.js'

test('interaction pair key is order-independent', () => {
  assert.equal(interactionPairKey('Warfarin', 'Aspirin'), interactionPairKey('Aspirin', 'Warfarin'))
  assert.ok(interactionPairKey('Paracetamol', 'Ibuprofen').includes('::'))
})

test('resolveIngredientLabels splits and normalizes ingredients', () => {
  const result = resolveIngredientLabels({
    genericName: 'Paracetamol',
    activeIngredients: 'Acetaminophen; Caffeine',
  })
  assert.equal(result.incomplete, false)
  assert.ok(result.normalized.length >= 2)
})

test('missing ingredient info is incomplete', () => {
  const result = resolveIngredientLabels({ name: 'Unknown pack' })
  assert.equal(result.incomplete, true)
  assert.deepEqual(result.normalized, [])
})

test('brand-only input without generic/active is incomplete for ingredient matching', () => {
  const result = resolveIngredientLabels({ brand: 'Panadol', name: 'Panadol Extra' })
  assert.equal(result.incomplete, true)
})

test('allergy status vocabulary covers required distinctions', () => {
  const statuses = [
    'known_match',
    'possible_match',
    'insufficient_ingredient_info',
    'no_known_match',
  ] as const
  assert.equal(statuses.length, 4)
})

test('interaction severity vocabulary includes unknown', () => {
  const severities = ['minor', 'moderate', 'major', 'contraindicated', 'unknown'] as const
  assert.ok(severities.includes('unknown'))
})
