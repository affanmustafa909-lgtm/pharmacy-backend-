import { prisma } from '../lib/prisma.js'

// Only remove custody records belonging to the caller's own disposable test orders.
export async function deleteTestParcelHistory(orderIds: string[]) {
  if (!orderIds.length) return
  const url = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid')
  if (process.env.HERA_DISPOSABLE_TEST_DB !== 'confirmed' || url.hostname !== '127.0.0.1' ||
      url.port !== '5437' || !/^\/hera_marketplace_test_[0-9]+$/.test(url.pathname)) {
    throw new Error('Custody cleanup requires the verified disposable test database')
  }
  const [db] = await prisma.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`
  if (url.pathname !== `/${db!.name}`) throw new Error('Unexpected test database identity')
  await prisma.$transaction(async tx => {
    const parcels = await tx.deliveryParcel.findMany({ where: { orderId: { in: orderIds } }, select: { id: true } })
    const ids = parcels.map(p => p.id)
    await tx.parcelCustodyEvent.deleteMany({ where: { parcelId: { in: ids } } })
    await tx.parcelHandover.deleteMany({ where: { parcelId: { in: ids } } })
    await tx.deliveryParcel.deleteMany({ where: { id: { in: ids } } })
  })
}
