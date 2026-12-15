import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import {
  deleteAllScanHistory,
  deleteScanHistoryItem,
  getScanHistoryItem,
  listScanHistory,
  syncOfflineScanHistory,
} from '../services/scanHistoryService.js'

export const scanHistoryRouter = Router()
scanHistoryRouter.use(requireAuth, requireRole('CUSTOMER'))

scanHistoryRouter.post('/sync', async (req, res, next) => {
  try {
    const body = z
      .object({
        items: z
          .array(
            z.object({
              clientId: z.string().trim().min(8).max(80),
              method: z.enum(['barcode', 'ocr', 'manual', 'vision']),
              status: z.enum([
                'exact',
                'possible',
                'unidentified',
                'pending_review',
                'failed',
              ]),
              barcode: z.string().trim().max(64).optional().nullable(),
              queryText: z.string().trim().max(500).optional(),
              matchLabel: z.string().trim().max(300).optional(),
              productId: z.string().trim().min(1).optional().nullable(),
              medicineId: z.string().trim().min(1).optional().nullable(),
              storeId: z.string().trim().min(1).optional().nullable(),
              createdAt: z.string().trim().max(40).optional(),
              meta: z.record(z.unknown()).optional(),
            }),
          )
          .max(50),
      })
      .parse(req.body)
    const result = await syncOfflineScanHistory({
      customerId: req.user!.id,
      items: body.items.map((item) => ({
        ...item,
        meta: item.meta as never,
      })),
    })
    res.json(result)
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, error.issues[0]?.message || 'Invalid sync payload') : error)
  }
})

scanHistoryRouter.get('/mine', async (req, res, next) => {
  try {
    const page = Number(req.query.page || 1)
    const limit = Number(req.query.limit || 20)
    const result = await listScanHistory({
      customerId: req.user!.id,
      page: Number.isFinite(page) ? page : 1,
      limit: Number.isFinite(limit) ? limit : 20,
    })
    res.json({
      page: result.page,
      limit: result.limit,
      total: result.total,
      items: result.items.map((item) => ({
        id: item.id,
        method: item.method,
        barcode: item.barcode,
        queryText: item.queryText,
        status: item.status,
        matchLabel: item.matchLabel,
        storeId: item.storeId,
        createdAt: item.createdAt.toISOString(),
        product: item.product
          ? {
              id: item.product.id,
              name: item.product.name,
              brand: item.product.brand,
              genericName: item.product.genericName,
              strength: item.product.strength,
              unitLabel: item.product.unitLabel,
              imageUrl: item.product.imageUrl,
              available:
                item.product.published && item.product.onlineSale && !item.product.held,
            }
          : null,
        pendingMedicine: item.pendingMedicine,
      })),
    })
  } catch (error) {
    next(error)
  }
})

scanHistoryRouter.delete('/mine', async (req, res, next) => {
  try {
    const result = await deleteAllScanHistory(req.user!.id)
    res.json(result)
  } catch (error) {
    next(error)
  }
})

scanHistoryRouter.get('/:id', async (req, res, next) => {
  try {
    const item = await getScanHistoryItem({ customerId: req.user!.id, id: String(req.params.id) })
    res.json({ item })
  } catch (error) {
    next(error)
  }
})

scanHistoryRouter.delete('/:id', async (req, res, next) => {
  try {
    await deleteScanHistoryItem({ customerId: req.user!.id, id: String(req.params.id) })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})
