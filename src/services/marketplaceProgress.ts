/** Summarize current parcel states without treating a single delivery as group completion. */
export function marketplaceProgress(orders: ReadonlyArray<{ status: string }>) {
  const delivered = orders.filter((order) => order.status === 'delivered').length
  const cancelled = orders.filter((order) => order.status === 'cancelled').length
  const needsAttention = orders.filter((order) =>
    ['delivery_failed', 'returned_to_pharmacy'].includes(order.status),
  ).length
  const total = orders.length
  const status = total > 0 && delivered === total
    ? 'delivered'
    : needsAttention > 0
      ? 'needs_attention'
      : cancelled === total && total > 0
        ? 'cancelled'
        : delivered > 0
          ? 'partially_delivered'
          : 'in_progress'
  return { status, total, delivered, cancelled, needsAttention }
}
