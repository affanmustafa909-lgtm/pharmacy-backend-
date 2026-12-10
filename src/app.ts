import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import path from 'node:path'
import { adminOrderRouter } from './routes/adminOrders.js'
import { errorHandler } from './middleware/error.js'
import { adminRouter } from './routes/admin.js'
import { authRouter } from './routes/auth.js'
import { addressRouter } from './routes/addresses.js'
import { catalogRouter } from './routes/catalog.js'
import { customerOrderRouter } from './routes/customerOrders.js'
import { favoritesRouter } from './routes/favorites.js'
import { importRouter } from './routes/import.js'
import { notificationRouter } from './routes/notifications.js'
import { prescriptionRouter } from './routes/prescriptions.js'
import { reminderRouter } from './routes/reminders.js'
import { reportRouter } from './routes/reports.js'
import { reviewsRouter } from './routes/reviews.js'
import { riderRouter } from './routes/rider.js'
import { teamRouter } from './routes/team.js'
import { stockRouter } from './routes/stock.js'
import { purchasingRouter } from './routes/purchasing.js'
import { operationsRouter } from './routes/operations.js'
import { payoutsRouter } from './routes/payouts.js'
import { storeComplianceRouter } from './routes/storeCompliance.js'
import { familyRouter } from './routes/family.js'
import { adminLoyaltyRouter, customerLoyaltyRouter } from './routes/loyalty.js'
import { prescriptionQuoteRouter } from './routes/prescriptionQuotes.js'
import { adminPaymentRouter, paymentRouter } from './routes/payments.js'
import { pharmacistChatRouter } from './routes/pharmacistChat.js'
import { aiRouter } from './routes/ai.js'
export function createApp() {
  const app = express()
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }))
  app.use(cors({ origin: true }))
  app.use(express.json({ limit: '1mb' }))
  // Prescription photos are private: browsers and shared caches must not keep them.
  app.use('/uploads/prescriptions', (_req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('X-Robots-Tag', 'noindex')
    next()
  })
  // Delivery proofs live under private/ and are only streamed via authenticated routes.
  app.use('/uploads/delivery-proofs', (_req, res) => {
    res.status(403).json({ message: 'Delivery proofs require an authenticated download route' })
  })
  app.use('/uploads', express.static(path.resolve('uploads'), { index: false, dotfiles: 'deny' }))
  app.get('/health', (_req, res) => {
    res.json({ ok: true })
  })
  app.use('/auth', authRouter)
  app.use('/catalog', catalogRouter)
  app.use('/orders', customerOrderRouter)
  app.use('/payments', paymentRouter)
  app.use('/reviews', reviewsRouter)
  app.use('/messages', pharmacistChatRouter)
  app.use('/ai', aiRouter)
  app.use('/admin/orders', adminOrderRouter)
  app.use('/admin/payments', adminPaymentRouter)
  app.use('/addresses', addressRouter)
  app.use('/favorites', favoritesRouter)
  app.use('/reminders', reminderRouter)
  app.use('/family', familyRouter)
  app.use('/prescriptions', prescriptionRouter)
  app.use('/notifications', notificationRouter)
  app.use('/rider', riderRouter)
  app.use('/admin/products/import', importRouter)
  app.use('/admin/reports', reportRouter)
  app.use('/admin/stock', stockRouter)
  app.use('/admin/purchasing', purchasingRouter)
  app.use('/admin/operations', operationsRouter)
  app.use('/admin/payouts', payoutsRouter)
  app.use('/admin/store-compliance', storeComplianceRouter)
  app.use('/admin/loyalty', adminLoyaltyRouter)
  app.use('/admin/prescription-quotes', prescriptionQuoteRouter)
  app.use('/loyalty', customerLoyaltyRouter)
  app.use('/admin', teamRouter)
  app.use('/admin', adminRouter)
  app.use(errorHandler)
  return app
}