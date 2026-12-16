import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import test, { after, before } from 'node:test'
import { createApp } from '../app.js'
import { prisma } from '../lib/prisma.js'

const app = createApp()
const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
const tinyJpeg = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAkGBxAQEBUQEBAVFRUVFRUVFRUVFRUWFxUVFRUYHSggGBolGxUVITEhJSkrLi4uFx8zODMtNygtLisBCgoKDg0OGxAQGy0lHyUtLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLS0tLf/AABEIAAEAAQMBIgACEQEDEQH/xAAbAAACAwEBAQAAAAAAAAAAAAADBAECBQYAB//EABUBAQEAAAAAAAAAAAAAAAAAAAAB/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEAMQAAABwP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Af//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Af//Z',
  'base64',
)

let server: http.Server
let baseUrl = ''
let storeId = ''
const createdUserIds: string[] = []
const createdRiderIds: string[] = []
const uploadedFiles: string[] = []

function jpegFile(name: string) {
  return new File([tinyJpeg], name, { type: 'image/jpeg' })
}

async function register(form: FormData) {
  const response = await fetch(`${baseUrl}/auth/rider/register`, {
    method: 'POST',
    body: form,
  })
  const text = await response.text()
  let payload: Record<string, unknown> | null = null
  try {
    payload = text ? (JSON.parse(text) as Record<string, unknown>) : null
  } catch {
    payload = { raw: text }
  }
  return { status: response.status, body: payload }
}

before(async () => {
  const store = await prisma.store.findFirst({
    where: { status: 'active' },
    orderBy: { createdAt: 'asc' },
  })
  assert.ok(store, 'Need an active store for rider register tests')
  storeId = store.id

  server = http.createServer(app)
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${address.port}`
})

after(async () => {
  if (createdRiderIds.length) {
    await prisma.rider.deleteMany({ where: { id: { in: createdRiderIds } } })
  }
  if (createdUserIds.length) {
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } })
  }
  for (const file of uploadedFiles) {
    try {
      fs.unlinkSync(file)
    } catch {
      /* ignore missing cleanup files */
    }
  }
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()))
  })
  await prisma.$disconnect()
})

test('rider register rejects missing vehicle document', async () => {
  const form = new FormData()
  form.append('name', 'No Vehicle Rider')
  form.append('email', `novhicle.${suffix}@example.com`)
  form.append('password', 'Rider!234')
  form.append('phone', '03001234567')
  form.append('preferredStoreId', storeId)
  form.append('vehicle', 'Bike')
  form.append('idDocument', jpegFile('id.jpg'))
  form.append('licenseDocument', jpegFile('license.jpg'))

  const result = await register(form)
  assert.equal(result.status, 400)
  assert.match(String(result.body?.error || result.body?.message || ''), /vehicle/i)
})

test('rider register accepts id, license, and vehicle documents', async () => {
  const email = `withvehicle.${suffix}@example.com`
  const form = new FormData()
  form.append('name', 'With Vehicle Rider')
  form.append('email', email)
  form.append('password', 'Rider!234')
  form.append('phone', '03007654321')
  form.append('preferredStoreId', storeId)
  form.append('vehicle', 'Bike')
  form.append('idDocument', jpegFile('id.jpg'))
  form.append('licenseDocument', jpegFile('license.jpg'))
  form.append('vehicleDocument', jpegFile('vehicle.jpg'))

  const result = await register(form)
  assert.equal(result.status, 201, JSON.stringify(result.body))
  assert.equal(result.body?.ok, true)
  assert.equal(result.body?.pending, true)

  const user = await prisma.user.findUnique({ where: { email } })
  assert.ok(user)
  createdUserIds.push(user.id)

  const rider = await prisma.rider.findUnique({ where: { userId: user.id } })
  assert.ok(rider)
  createdRiderIds.push(rider.id)
  assert.equal(rider.approvalStatus, 'pending')
  assert.ok(rider.idDocumentUrl.includes('/uploads/riders/'))
  assert.ok(rider.licenseDocumentUrl.includes('/uploads/riders/'))
  assert.ok(rider.vehicleDocumentUrl.includes('/uploads/riders/'))
  assert.match(rider.vehicleDocumentUrl, /vehicle/i)

  for (const relative of [rider.idDocumentUrl, rider.licenseDocumentUrl, rider.vehicleDocumentUrl]) {
    const absolute = path.resolve(relative.replace(/^\//, ''))
    uploadedFiles.push(absolute)
    assert.ok(fs.existsSync(absolute), `missing upload file ${absolute}`)
  }
})
