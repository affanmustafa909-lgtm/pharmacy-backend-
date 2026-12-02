import { Router } from 'express'
import { z } from 'zod'
import { HttpError } from '../lib/http.js'
import { prisma } from '../lib/prisma.js'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { money } from '../services/money.js'

export const favoriteRouter = Router()
favoriteRouter.use(requireAuth, requireRole('CUSTOMER'))

// Customer ki saved (favorite) medicines
favoriteRouter.get('/mine', async (req, res) => {
  const rows = await prisma.favorite.findMany({
    where: { customerId: req.user!.id },
    orderBy: { createdAt: 'desc' },
  })
  const products = await prisma.product.findMany({
    where: { id: { in: rows.map((row) => row.productId) } },
    include: { store: { select: { name: true } } },
  })
  const byId = new Map(products.map((product) => [product.id, product]))
  res.json({
    favorites: rows
      .map((row) => {
        const product = byId.get(row.productId)
        if (!product) return null
        return {
          productId: product.id,
          storeId: product.storeId,
          storeName: product.store.name,
          name: product.name,
          brand: product.brand,
          strength: product.strength,
          unitLabel: product.unitLabel,
          price: money(product.price),
          stock: product.stock,
          rxRequired: product.rxRequired,
        }
      })
      .filter(Boolean),
  })
})

favoriteRouter.post('/', async (req, res, next) => {
  try {
    const body = z.object({ productId: z.string().min(1) }).parse(req.body)
    const product = await prisma.product.findUnique({ where: { id: body.productId } })
    if (!product) throw new HttpError(404, 'Medicine not found')
    await prisma.favorite.upsert({
      where: { customerId_productId: { customerId: req.user!.id, productId: body.productId } },
      create: { customerId: req.user!.id, productId: body.productId },
      update: {},
    })
    res.status(201).json({ ok: true })
  } catch (error) {
    next(error instanceof z.ZodError ? new HttpError(400, 'Choose a medicine') : error)
  }
})

favoriteRouter.delete('/:productId', async (req, res, next) => {
  try {
    await prisma.favorite.deleteMany({ where: { customerId: req.user!.id, productId: req.params.productId } })
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})
