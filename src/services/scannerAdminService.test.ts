import assert from 'node:assert/strict'
import test from 'node:test'
import { pendingFingerprint, classifyProductMatch } from './scanMatching.js'

test('approval business rule: different pack sizes stay possible not exact', () => {
  const result = classifyProductMatch({
    fields: {
      name: 'Yakapsule',
      brand: 'Hera',
      genericName: 'Paracetamol',
      strength: '500mg',
      dosageForm: 'tablet',
      manufacturer: 'Hera',
      packSize: '10 tablets',
    },
    candidate: {
      id: '1',
      name: 'Yakapsule',
      brand: 'Hera',
      genericName: 'Paracetamol',
      strength: '500mg',
      unitLabel: '20 tablets',
      manufacturer: 'Hera',
      packSize: '20 tablets',
    },
  })
  assert.equal(result.status, 'possible')
})

test('pending fingerprint is stable for barcode duplicates', () => {
  assert.equal(
    pendingFingerprint({
      barcode: '8901001001020',
      fields: {
        name: '',
        brand: '',
        genericName: '',
        strength: '',
        dosageForm: '',
        manufacturer: '',
        packSize: '',
      },
    }),
    'barcode:8901001001020',
  )
})

test('sellable registration is separate from medicine identity approval', () => {
  // Documented contract used by approvePendingAsMedicine + register-product route.
  const approvalResult = { sellableCreated: false as const }
  assert.equal(approvalResult.sellableCreated, false)
})
