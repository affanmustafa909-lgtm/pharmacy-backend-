export type DeliveryEtaType = 'standard' | 'express' | 'pickup'

export function getDeliveryEtaMinutes(
  deliveryType: DeliveryEtaType,
  distanceKm: number | null | undefined,
): number {
  if (deliveryType === 'pickup') return 20

  if (distanceKm == null || !Number.isFinite(distanceKm)) {
    return deliveryType === 'express' ? 30 : 60
  }

  if (distanceKm < 3) return deliveryType === 'express' ? 20 : 30
  if (distanceKm < 5) return deliveryType === 'express' ? 30 : 45
  if (distanceKm < 10) return deliveryType === 'express' ? 40 : 60
  if (distanceKm < 15) return deliveryType === 'express' ? 50 : 75

  return deliveryType === 'express' ? 75 : 120
}
