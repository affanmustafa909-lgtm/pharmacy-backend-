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
})

export const aiRouter = Router()
aiRouter.use(requireAuth, requireRole('CUSTOMER'))

aiRouter.post('/chat', async (req, res, next) => {
  try {
    const body = chatSchema.parse(req.body)
    const result = await chatWithAssistant({
      customerId: req.user!.id,
      message: body.message,
      storeId: body.storeId,
    })
    res.json(result)
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Check the message') : error)
  }
})
