import { HttpError } from '../lib/http.js'

type ReturnItem = { orderItemId: string; quantity: number; batchNumber?: string }

export function resolveReturnItems(
  original: Array<{ id: string; quantity: number }>,
  condition: 'intact' | 'partial' | 'damaged',
  restock: boolean,
  submitted?: ReturnItem[],
): ReturnItem[] {
  if (!restock || condition === 'damaged') return []
  if (condition === 'partial' && !submitted?.length) {
    throw new HttpError(400, 'Enter the actual sellable quantities for a partial return', 'RETURN_ITEMS_REQUIRED')
  }
  const items = submitted ?? original.map((item) => ({ orderItemId: item.id, quantity: item.quantity }))
  const seen = new Set<string>()
  for (const item of items) {
    const source = original.find((entry) => entry.id === item.orderItemId)
    if (!source || seen.has(item.orderItemId) || !Number.isInteger(item.quantity) || item.quantity < 1 ||
      item.quantity > source.quantity || (condition === 'intact' && item.quantity !== source.quantity)) {
      throw new HttpError(400, 'Invalid returned item quantities', 'RETURN_QUANTITY_MISMATCH')
    }
    seen.add(item.orderItemId)
  }
  if (condition === 'intact' && seen.size !== original.length) {
    throw new HttpError(400, 'Confirm every item for an intact return', 'RETURN_QUANTITY_MISMATCH')
  }
  return items
}
