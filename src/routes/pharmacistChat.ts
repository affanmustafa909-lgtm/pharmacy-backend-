import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import {
  PHARMACIST_MESSAGE_MAX,
  getCustomerThreadForCustomer,
  listCustomerMessages,
  sendCustomerMessage,
} from '../services/pharmacistChat.js'

const sendSchema = z.object({
  text: z
    .string({ required_error: 'Type a message first' })
    .trim()
    .min(1, 'Type a message first')
    .max(PHARMACIST_MESSAGE_MAX, `Keep messages under ${PHARMACIST_MESSAGE_MAX} characters`),
  storeId: z.string().trim().min(1).optional(),
})

function optionalStoreId(value: unknown) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

export const pharmacistChatRouter = Router()
pharmacistChatRouter.use(requireAuth, requireRole('CUSTOMER'))

/** Full thread + messages for the signed-in customer (optional ?storeId= for pharmacy chat). */
pharmacistChatRouter.get('/mine', async (req, res, next) => {
  try {
    const storeId = optionalStoreId(req.query.storeId)
    const payload = await getCustomerThreadForCustomer(req.user!.id, storeId)
    res.json(payload)
  } catch (error) {
    next(error)
  }
})

/** Latest messages (optional ?storeId=&after=ISO for polling). */
pharmacistChatRouter.get('/mine/messages', async (req, res, next) => {
  try {
    const after = typeof req.query.after === 'string' ? req.query.after : undefined
    const storeId = optionalStoreId(req.query.storeId)
    const limit = req.query.limit != null ? Number(req.query.limit) : undefined
    const payload = await listCustomerMessages({
      customerId: req.user!.id,
      storeId,
      after,
      limit: Number.isFinite(limit) ? limit : undefined,
    })
    res.json(payload)
  } catch (error) {
    next(error)
  }
})

pharmacistChatRouter.post('/mine/messages', async (req, res, next) => {
  try {
    const body = sendSchema.parse(req.body)
    const message = await sendCustomerMessage({
      customerId: req.user!.id,
      text: body.text,
      storeId: body.storeId,
    })
    res.status(201).json({ message })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the message') : error)
  }
})
