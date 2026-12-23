import { adminErpRouter } from './routes/adminErp.js'
import { adminMedSubsRouter } from './routes/adminMedSubs.js'
import { adminCabinetRouter } from './routes/adminCabinet.js'
import { adminFamilyRouter } from './routes/adminFamily.js'
import cors from 'cors'
import express from 'express'
import helmet from 'helmet'
import path from 'node:path'
import { adminOrderRouter } from './routes/adminOrders.js'
import { errorHandler } from './middleware/error.js'
import { adminRouter } from './routes/admin.js'
import { accountingRouter } from './routes/accounting.js'
import { erpPhase2Router } from './routes/erpPhase2.js'
import { intelligenceRouter } from './routes/intelligence.js'
import { khataRouter } from './routes/khata.js'
import { posRouter } from './routes/pos.js'
import { authRouter } from './routes/auth.js'
import { addressRouter } from './routes/addresses.js'
import { catalogRouter } from './routes/catalog.js'
import { customerOrderRouter } from './routes/customerOrders.js'
import { favoritesRouter } from './routes/favorites.js'
import { importRouter } from './routes/import.js'
import { notificationRouter } from './routes/notifications.js'
import { prescriptionRouter } from './routes/prescriptions.js'
import { reminderRouter } from './routes/reminders.js'
import { subscriptionRouter } from './routes/subscriptions.js'
import { reportRouter } from './routes/reports.js'
import { reviewsRouter } from './routes/reviews.js'
import { adminReviewsRouter } from './routes/adminReviews.js'
import { riderRouter } from './routes/rider.js'
import { riderDutyRouter } from './routes/riderDuty.js'
import { adminRiderDutyRouter } from './routes/adminRiderDuty.js'
import { teamRouter } from './routes/team.js'
import { stockRouter } from './routes/stock.js'
import { purchasingRouter } from './routes/purchasing.js'
import { adminPaymentRouter, paymentRouter } from './routes/payments.js'
import { pharmacistChatRouter } from './routes/pharmacistChat.js'
import { aiRouter } from './routes/ai.js'
import { systemRouter } from './routes/system.js'
import { scanHistoryRouter } from './routes/scanHistory.js'
import { pendingMedicinesRouter } from './routes/pendingMedicines.js'
import {
  medicineReportsAdminRouter,
  medicineReportsCustomerRouter,
} from './routes/medicineReports.js'
import {
  scannerAssistanceAdminRouter,
  scannerAssistanceCustomerRouter,
} from './routes/scannerAssistance.js'
import { customerSafetyRouter } from './routes/customerSafety.js'
import { familyRouter } from './routes/family.js'
import { adminSafetyRouter } from './routes/adminSafety.js'
import { env } from './env.js'

export function createApp() {
  const app = express()

  app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }))
  app.use(
    cors({
      origin(origin, callback) {
        if (!origin) return callback(null, true)
        if (env.corsOrigins.length === 0) return callback(null, !env.isProd)
        if (env.corsOrigins.includes('*') || env.corsOrigins.includes(origin)) {
          return callback(null, true)
        }
        return callback(null, false)
      },
    }),
  )
  app.use(express.json({ limit: '1mb' }))

  // Private files must only be served through authenticated download routes.
  app.use('/uploads/prescriptions', (_req, res) => {
    res.status(403).json({ message: 'Prescription images require an authenticated download route' })
  })
  app.use('/uploads/riders', (_req, res) => {
    res.status(403).json({ message: 'Rider documents require an authenticated download route' })
  })
  app.use('/uploads/delivery-proofs', (_req, res) => {
    res.status(403).json({ message: 'Delivery proofs require an authenticated download route' })
  })
  app.use('/uploads/scan-pending', (_req, res) => {
    res.status(403).json({ message: 'Scan images require an authenticated download route' })
  })
  app.use('/uploads/reviews', (_req, res) => {
    res.status(403).json({ message: 'Review photos require an authorized review photo route' })
  })

  app.use('/uploads', express.static(path.resolve('uploads'), {
    index: false,
    dotfiles: 'deny',
  }))

  app.get('/health', (_req, res) => {
    res.json({ ok: true })
  })

  app.use('/system', systemRouter)
  app.use('/auth', authRouter)
  app.use('/catalog', catalogRouter)
  app.use('/scan-history', scanHistoryRouter)
  app.use('/medicine-reports', medicineReportsCustomerRouter)
  app.use('/scanner-assistance', scannerAssistanceCustomerRouter)
  app.use('/safety', customerSafetyRouter)
  app.use('/admin/family', adminFamilyRouter)
  app.use('/admin/erp-subscriptions', adminErpRouter)
  app.use('/admin/medicine-subscriptions', adminMedSubsRouter)
  app.use('/admin/cabinet', adminCabinetRouter)
  app.use('/family', familyRouter)
  app.use('/admin/pending-medicines', pendingMedicinesRouter)
  app.use('/admin/medicine-reports', medicineReportsAdminRouter)
  app.use('/admin/scanner-assistance', scannerAssistanceAdminRouter)
  app.use('/admin/safety', adminSafetyRouter)
  app.use('/orders', customerOrderRouter)
  app.use('/payments', paymentRouter)
  app.use('/reviews', reviewsRouter)
  app.use('/admin/reviews', adminReviewsRouter)
  app.use('/messages', pharmacistChatRouter)
  app.use('/ai', aiRouter)

  app.use('/admin/orders', adminOrderRouter)
  app.use('/admin/payments', adminPaymentRouter)
  app.use('/addresses', addressRouter)
  app.use('/favorites', favoritesRouter)
  app.use('/reminders', reminderRouter)
  app.use('/subscriptions', subscriptionRouter)
  app.use('/prescriptions', prescriptionRouter)
  app.use('/notifications', notificationRouter)
  app.use('/rider', riderRouter)
  app.use('/rider', riderDutyRouter)
  app.use('/admin/rider-duty', adminRiderDutyRouter)
  app.use('/admin/products/import', importRouter)
  app.use('/admin/reports', reportRouter)
  app.use('/admin/stock', stockRouter)
  app.use('/admin/purchasing', purchasingRouter)
  app.use('/admin/pos', posRouter)
  app.use('/admin/erp/accounting', accountingRouter)
  app.use('/admin/erp/khata', khataRouter)
  app.use('/admin/erp/intelligence', intelligenceRouter)
  app.use('/admin/erp', erpPhase2Router)
  app.use('/admin', teamRouter)
  app.use('/admin', adminRouter)

  app.use((_req, res) => {
    res.status(404).json({ message: 'Not found' })
  })
  app.use(errorHandler)

  return app
}
