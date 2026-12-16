import { Router } from 'express'
import { getActiveCurrencyConfig } from '../services/currency.js'

export const systemRouter = Router()

/**
 * Public system configuration used by Admin Portal, Customer App, and Rider App.
 * Single source of truth for active display currency.
 */
systemRouter.get('/currency', async (_req, res, next) => {
  try {
    // Always read through (force) so clients never receive a stale in-memory cache.
    const currency = await getActiveCurrencyConfig(true)
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate')
    res.setHeader('Pragma', 'no-cache')
    res.json({
      currency,
      note:
        'Currency switching updates display formatting system-wide. Stored order and payment amounts are not converted.',
    })
  } catch (error) {
    next(error)
  }
})
