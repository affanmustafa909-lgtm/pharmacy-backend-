import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { chatWithAssistant } from '../services/aiAssistant.js'

const chatSchema = z.object({
  message: z
    .string({ required_error: 'Type a message' })
    .trim()
    .min(1, 'Type a message')
    .max(1000, 'Keep questions under 1000 characters'),
  storeId: z.string().trim().min(1).optional(),
  history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        text: z.string().trim().min(1).max(1000),
      }),
    )
    .max(12)
    .optional(),
})

const chatRateBuckets = new Map<string, { count: number; resetAt: number }>()
const CHAT_RATE_LIMIT_MAX = 20
const CHAT_RATE_WINDOW_MS = 60_000

function checkChatRateLimit(customerId: string) {
  const now = Date.now()
  const entry = chatRateBuckets.get(customerId)
  if (!entry || entry.resetAt <= now) {
    chatRateBuckets.set(customerId, { count: 1, resetAt: now + CHAT_RATE_WINDOW_MS })
    return
  }
  if (entry.count >= CHAT_RATE_LIMIT_MAX) {
    throw new HttpError(429, 'Too many messages. Please wait a moment and try again.', 'RATE_LIMITED')
  }
  entry.count += 1
}

export const aiRouter = Router()
aiRouter.use(requireAuth, requireRole('CUSTOMER'))

aiRouter.post('/chat', async (req, res, next) => {
  try {
    checkChatRateLimit(req.user!.id)
    const body = chatSchema.parse(req.body)
    const result = await chatWithAssistant({
      customerId: req.user!.id,
      message: body.message,
      storeId: body.storeId,
      history: body.history,
    })
    res.json(result)
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the message') : error)
  }
})
