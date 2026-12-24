import { createApp } from './app.js'
import { env } from './env.js'
import { startReorderReminderScheduler } from './services/reorderReminders.js'

createApp().listen(env.port, '0.0.0.0', () => {
  console.log(`Hera API listening on http://0.0.0.0:${env.port}`)
  if (process.env.NODE_ENV === 'development' && process.env.HERA_LOCAL_DISABLE_REORDER_SCHEDULER === '1') {
    console.log('Reorder reminder scheduler disabled for local development')
  } else {
    startReorderReminderScheduler(60_000)
    console.log('Reorder reminder scheduler started (60s)')
  }
})
