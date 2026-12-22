import { createApp } from './app.js'
import { env } from './env.js'
import { startDoseReminderScheduler } from './services/doseReminders.js'
import { startReorderReminderScheduler } from './services/reorderReminders.js'
import { startSubscriptionRefillScheduler } from './services/subscriptions.js'

createApp().listen(env.port, '0.0.0.0', () => {
  console.log(`Hera API listening on http://0.0.0.0:${env.port}`)
  startReorderReminderScheduler(60_000)
  console.log('Reorder reminder scheduler started (60s)')
  startDoseReminderScheduler(60_000)
  console.log('Dose reminder scheduler started (60s)')
  startSubscriptionRefillScheduler(60_000)
  console.log('Subscription refill scheduler started (60s)')
})
