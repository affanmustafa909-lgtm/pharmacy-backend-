import { prisma } from '../lib/prisma.js'
import { daysLeft, isExpired } from '../lib/expiry.js'

const EXPIRY_SOON_DAYS = 90

/**
 * Ensure pharmacy desks see unread notices for low stock and near-expiry
 * inventory. Idempotent within a short window by title+storeId+kind.
 */
export async function ensureInventoryNotices(storeIds?: string[] | null) {
  const stores = await prisma.store.findMany({
    where: storeIds?.length ? { id: { in: storeIds } } : { status: { not: 'archived' } },
    select: { id: true, name: true, lowStockThreshold: true },
  })
  if (!stores.length) return

  const since = new Date(Date.now() - 6 * 60 * 60 * 1000)
  for (const store of stores) {
    const products = await prisma.product.findMany({
      where: { storeId: store.id, published: true, held: false },
      select: {
        id: true,
        name: true,
        stock: true,
        expiry: true,
        lowStockAlerts: true,
        lowStockThreshold: true,
      },
    })
    const threshold = store.lowStockThreshold ?? 12
    const low = products.filter(
      (item) => item.lowStockAlerts && item.stock > 0 && item.stock <= (item.lowStockThreshold ?? threshold),
    )
    const expired = products.filter((item) => item.stock > 0 && isExpired(item.expiry))
    const expiring = products.filter((item) => {
      if (item.stock <= 0 || isExpired(item.expiry)) return false
      const left = daysLeft(item.expiry)
      return left != null && left - 1 <= EXPIRY_SOON_DAYS
    })

    if (low.length) {
      const title = 'Low stock alert'
      const exists = await prisma.notice.findFirst({
        where: { storeId: store.id, kind: 'low_stock', title, createdAt: { gte: since } },
      })
      if (!exists) {
        await prisma.notice.create({
          data: {
            title,
            body: `${store.name}: ${low
              .slice(0, 5)
              .map((item) => `${item.name} (${item.stock})`)
              .join(', ')}${low.length > 5 ? '…' : ''}`,
            at: 'Just now',
            page: 'medicines',
            storeId: store.id,
            kind: 'low_stock',
          },
        })
      }
    }

    if (expiring.length || expired.length) {
      const title = expired.length ? 'Expiry alert' : 'Expiring soon'
      const exists = await prisma.notice.findFirst({
        where: { storeId: store.id, kind: 'expiry', title, createdAt: { gte: since } },
      })
      if (!exists) {
        const rows = [...expired, ...expiring].slice(0, 5)
        await prisma.notice.create({
          data: {
            title,
            body: `${store.name}: ${rows
              .map((item) => `${item.name} · ${item.expiry || 'n/a'} · qty ${item.stock}`)
              .join('; ')}${expired.length + expiring.length > 5 ? '…' : ''}`,
            at: 'Just now',
            page: 'medicines',
            storeId: store.id,
            kind: 'expiry',
          },
        })
      }
    }
  }
}
