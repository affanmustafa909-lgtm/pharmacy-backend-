import assert from 'node:assert/strict'
import test, { before, after } from 'node:test'
import { clearMailMockOutbox, getMailMockOutbox } from './mail.js'
import { buildDeliveryOtpEmail } from './mail.js'
import { hashDeliveryOtp } from './deliveryOtp.js'

before(() => {
  process.env.SMTP_MOCK = '1'
  clearMailMockOutbox()
})

after(() => {
  clearMailMockOutbox()
})

test('delivery OTP hash is deterministic and peppered', () => {
  process.env.OTP_PEPPER = 'test-pepper'
  const a = hashDeliveryOtp('order-1', '123456')
  const b = hashDeliveryOtp('order-1', '123456')
  const c = hashDeliveryOtp('order-1', '654321')
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.equal(a.length, 64)
})

test('OTP email template includes order and expiry without leaking secrets in subject wrongly', () => {
  const mail = buildDeliveryOtpEmail({
    pharmacyName: 'Hera Ali Pharmacy',
    orderNumber: 'RX-10481',
    code: '482913',
    expiresMinutes: 5,
  })
  assert.match(mail.subject, /RX-10481/)
  assert.match(mail.html, /482913/)
  assert.match(mail.html, /5 minutes/)
  assert.match(mail.text, /482913/)
  assert.match(mail.html, /Security warning/i)
})

test('SMTP mock outbox captures sends', async () => {
  clearMailMockOutbox()
  const { sendMail } = await import('./mail.js')
  await sendMail({
    to: 'customer@example.com',
    subject: 'test',
    text: 'hello',
    html: '<p>hello</p>',
  })
  const box = getMailMockOutbox()
  assert.equal(box.length, 1)
  assert.equal(box[0]?.to, 'customer@example.com')
  assert.equal(box[0]?.subject, 'test')
})
