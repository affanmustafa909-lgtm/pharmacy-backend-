import 'dotenv/config'
import { PrismaClient } from '@prisma/client'
import { hashPassword } from '../src/lib/auth.js'
import { DEFAULT_MOBILE_CONFIG } from '../src/services/mobileConfig.js'
import { dec } from '../src/services/money.js'

const prisma = new PrismaClient()

/** Demo store codes owned by the seed. User-created stores (any other code) are never deleted. */
const DEMO_CODES = ['ALI', 'CTY', 'HCP', 'NEW'] as const

async function wipeAll() {
  await prisma.orderMessage.deleteMany()
  await prisma.orderActivity.deleteMany()
  await prisma.orderCharge.deleteMany()
  await prisma.orderItem.deleteMany()
  await prisma.order.deleteMany()
  await prisma.checkoutGroup.deleteMany()
  await prisma.paymentTransaction.deleteMany()
  await prisma.stockMovement.deleteMany()
  await prisma.inventoryBatch.deleteMany()
  await prisma.storeDeliveryOption.deleteMany()
  await prisma.staffInvite.deleteMany()
  await prisma.storeAssignment.deleteMany()
  await prisma.auditLog.deleteMany()
  await prisma.chargeRule.deleteMany()
  await prisma.service.deleteMany()
  await prisma.message.deleteMany()
  await prisma.messageThread.deleteMany()
  await prisma.customerNotification.deleteMany()
  await prisma.riderNotification.deleteMany()
  await prisma.stockAlert.deleteMany()
  await prisma.prescription.deleteMany()
  await prisma.product.deleteMany()
  await prisma.category.deleteMany()
  await prisma.company.deleteMany()
  await prisma.rider.deleteMany()
  await prisma.notice.deleteMany()
  await prisma.payout.deleteMany()
  await prisma.reminder.deleteMany()
  await prisma.campaign.deleteMany()
  await prisma.careEvent.deleteMany()
  await prisma.customerAddress.deleteMany()
  await prisma.promoCode.deleteMany()
  await prisma.user.deleteMany()
  await prisma.store.deleteMany()
  await prisma.setting.deleteMany()
}

async function main() {
  const force = process.env.FORCE_SEED === '1' || process.env.FORCE_SEED === 'true'
  const adminPassword = process.env.SEED_ADMIN_PASSWORD ?? 'HeraAdmin!234'
  const staffPassword = process.env.SEED_STAFF_PASSWORD ?? 'HeraStaff!234'
  const managerPassword = process.env.SEED_MANAGER_PASSWORD ?? 'HeraManager!234'
  const customerPassword = process.env.SEED_CUSTOMER_PASSWORD ?? 'HeraCustomer!234'

  if (force) {
    console.log('FORCE_SEED=1 — wiping all data, including user-created stores')
    await wipeAll()
  } else {
    console.log('Safe seed — demo data only. User-created stores are preserved.')
    console.log('Set FORCE_SEED=1 to fully reset the database.')
  }

  // Hours use Asia/Karachi. Keep late close so evening app orders still work.
  const defaultHours = {
    mon: { open: '09:00', close: '23:59' },
    tue: { open: '09:00', close: '23:59' },
    wed: { open: '09:00', close: '23:59' },
    thu: { open: '09:00', close: '23:59' },
    fri: { open: '09:00', close: '23:59' },
    sat: { open: '10:00', close: '23:59' },
    sun: { open: '10:00', close: '23:00' },
  }

  // First-create placeholders only — do not invent verified branch details.
  // Admin must set real Pakistan address + mapLat/mapLng + deliveryCities.
  // Re-seed update below does not overwrite address/city/coords.
  const storeDefs = [
    {
      code: 'ALI',
      name: 'Ali Pharmacy',
      address: 'Location pending — set real Pakistan address in Admin',
      city: '',
      country: 'Pakistan',
      openUntil: '11:59 PM',
      pharmacist: 'Ava Patel',
      phone: '',
      rating: 4.9,
      mapLat: null as number | null,
      mapLng: null as number | null,
      maxDeliveryDistanceKm: 40,
      deliveryCities: [] as string[],
    },
    {
      code: 'CTY',
      name: 'City Pharmacy',
      address: 'Location pending — set real Pakistan address in Admin',
      city: '',
      country: 'Pakistan',
      openUntil: '11:59 PM',
      pharmacist: 'Leo Martins',
      phone: '',
      rating: 4.7,
      mapLat: null as number | null,
      mapLng: null as number | null,
      maxDeliveryDistanceKm: 40,
      deliveryCities: [] as string[],
    },
    {
      code: 'HCP',
      name: 'Health Care Pharmacy',
      address: 'Location pending — set real Pakistan address in Admin',
      city: '',
      country: 'Pakistan',
      openUntil: '11:59 PM',
      pharmacist: 'Mina Rahman',
      phone: '',
      rating: 4.8,
      mapLat: null as number | null,
      mapLng: null as number | null,
      maxDeliveryDistanceKm: 40,
      deliveryCities: [] as string[],
    },
    {
      code: 'NEW',
      name: 'New Branch Pharmacy',
      address: 'Location pending — set real Pakistan address in Admin',
      city: '',
      country: 'Pakistan',
      openUntil: '11:59 PM',
      pharmacist: 'Nina Manager',
      phone: '',
      rating: 4.6,
      mapLat: null as number | null,
      mapLng: null as number | null,
      maxDeliveryDistanceKm: 40,
      deliveryCities: [] as string[],
    },
  ] as const

  const stores: Record<string, { id: string; code: string }> = {}
  for (const def of storeDefs) {
    const store = await prisma.store.upsert({
      where: { code: def.code },
      create: {
        ...def,
        weeklyHours: defaultHours,
        status: 'active',
        acceptingOrders: true,
        isOpen: true,
      },
      // Do not overwrite address/city/coords on re-seed (preserves Admin edits).
      update: {
        name: def.name,
        country: 'Pakistan',
        // Intentionally omit address/city/coords so Admin map edits survive re-seed.
        openUntil: def.openUntil,
        pharmacist: def.pharmacist,
        rating: def.rating,
        weeklyHours: defaultHours,
        status: 'active',
        acceptingOrders: true,
        isOpen: true,
        maxDeliveryDistanceKm: def.maxDeliveryDistanceKm,
      },
    })
    stores[def.code] = store
  }

  const ava = await prisma.user.upsert({
    where: { email: 'ava@hera.care' },
    create: {
      email: 'ava@hera.care',
      name: 'Ava Patel',
      role: 'ADMIN',
      deskRole: 'OWNER',
      canChangePrice: true,
      canRefund: true,
      passwordHash: await hashPassword(adminPassword),
      phone: '',
      city: '',
    },
    update: {
      role: 'ADMIN',
      deskRole: 'OWNER',
      canChangePrice: true,
      canRefund: true,
      passwordHash: await hashPassword(adminPassword),
    },
  })
  const leo = await prisma.user.upsert({
    where: { email: 'leo@hera.care' },
    create: {
      email: 'leo@hera.care',
      name: 'Leo Martins',
      role: 'STAFF',
      deskRole: 'PHARMACIST',
      storeId: stores.CTY.id,
      canVerifyMedicines: true,
      passwordHash: await hashPassword(staffPassword),
      city: '',
    },
    update: {
      role: 'STAFF',
      deskRole: 'PHARMACIST',
      storeId: stores.CTY.id,
      canVerifyMedicines: true,
      passwordHash: await hashPassword(staffPassword),
    },
  })
  const nina = await prisma.user.upsert({
    where: { email: 'nina@hera.care' },
    create: {
      email: 'nina@hera.care',
      name: 'Nina Manager',
      role: 'STAFF',
      deskRole: 'STORE_MANAGER',
      storeId: stores.NEW.id,
      canChangePrice: true,
      canRefund: false,
      passwordHash: await hashPassword(managerPassword),
      phone: '',
      city: '',
    },
    update: {
      role: 'STAFF',
      deskRole: 'STORE_MANAGER',
      storeId: stores.NEW.id,
      canChangePrice: true,
      canRefund: false,
      passwordHash: await hashPassword(managerPassword),
    },
  })
  await prisma.user.upsert({
    where: { email: 'michael.johnson@email.com' },
    create: {
      email: 'michael.johnson@email.com',
      name: 'Michael Johnson',
      role: 'CUSTOMER',
      passwordHash: await hashPassword(customerPassword),
      phone: '',
      city: '',
    },
    update: {
      passwordHash: await hashPassword(customerPassword),
    },
  })

  // Owner assignments for every store the owner should see (demo + any user-created).
  const allStores = await prisma.store.findMany({ select: { id: true, code: true } })
  for (const store of allStores) {
    await prisma.storeAssignment.upsert({
      where: { userId_storeId: { userId: ava.id, storeId: store.id } },
      create: {
        userId: ava.id,
        storeId: store.id,
        deskRole: 'OWNER',
        canChangePrice: true,
        canRefund: true,
        canVerifyMedicines: true,
        canModerateProductReviews: true,
      },
      update: {
        deskRole: 'OWNER',
        canChangePrice: true,
        canRefund: true,
        canVerifyMedicines: true,
        canModerateProductReviews: true,
      },
    })
  }
  await prisma.storeAssignment.upsert({
    where: { userId_storeId: { userId: leo.id, storeId: stores.CTY.id } },
    create: {
      userId: leo.id,
      storeId: stores.CTY.id,
      deskRole: 'PHARMACIST',
      canVerifyMedicines: true,
    },
    update: { deskRole: 'PHARMACIST', canVerifyMedicines: true },
  })
  await prisma.storeAssignment.upsert({
    where: { userId_storeId: { userId: nina.id, storeId: stores.NEW.id } },
    create: {
      userId: nina.id,
      storeId: stores.NEW.id,
      deskRole: 'STORE_MANAGER',
      canChangePrice: true,
      canRefund: false,
    },
    update: {
      deskRole: 'STORE_MANAGER',
      canChangePrice: true,
      canRefund: false,
    },
  })

  await prisma.store.update({
    where: { id: stores.CTY.id },
    data: { pharmacistUserId: leo.id, pharmacist: leo.name },
  })
  await prisma.store.update({
    where: { id: stores.NEW.id },
    data: { managerUserId: nina.id, pharmacistUserId: nina.id, pharmacist: nina.name },
  })

  const riderPassword = process.env.SEED_RIDER_PASSWORD ?? 'Rider!234'
  const riderDefs = [
    { email: 'alex.rider@hera.care', name: 'Alex Rider', storeId: stores.CTY.id, phone: '+1 (212) 555-0142', primary: true },
    { email: 'sam.rider@hera.care', name: 'Sam Courier', storeId: stores.NEW.id, phone: '+1 (212) 555-0177', primary: true },
    { email: 'jamie.rider@hera.care', name: 'Jamie Bike', storeId: stores.ALI.id, phone: '+1 (212) 555-0119', primary: true },
    { email: 'rio.rider@hera.care', name: 'Rio Dash', storeId: stores.HCP.id, phone: '+1 (212) 555-0160', primary: true },
  ]
  for (const def of riderDefs) {
    if (!def.storeId) continue
    const riderUser = await prisma.user.upsert({
      where: { email: def.email },
      create: {
        email: def.email,
        name: def.name,
        phone: def.phone,
        role: 'RIDER',
        storeId: def.storeId,
        passwordHash: await hashPassword(riderPassword),
      },
      update: {
        name: def.name,
        phone: def.phone,
        role: 'RIDER',
        storeId: def.storeId,
        passwordHash: await hashPassword(riderPassword),
      },
    })
    const existingRider = await prisma.rider.findFirst({ where: { userId: riderUser.id } })
    if (existingRider) {
      await prisma.rider.update({
        where: { id: existingRider.id },
        data: {
          storeId: def.storeId,
          name: def.name,
          phone: def.phone,
          active: true,
          isPrimary: def.primary,
          vehicle: 'Bike',
          approvalStatus: 'approved',
          reviewedAt: new Date(),
        },
      })
    } else {
      if (def.primary) {
        await prisma.rider.updateMany({
          where: { storeId: def.storeId, isPrimary: true },
          data: { isPrimary: false },
        })
      }
      await prisma.rider.create({
        data: {
          storeId: def.storeId,
          userId: riderUser.id,
          name: def.name,
          phone: def.phone,
          vehicle: 'Bike',
          active: true,
          isPrimary: def.primary,
          notes: 'Seeded pharmacy rider',
          approvalStatus: 'approved',
          reviewedAt: new Date(),
        },
      })
    }
  }

  const categoryNames = ['Medicines', 'Vitamins', 'Supplements', 'Devices']
  const categoryByName: Record<string, string> = {}
  for (const name of categoryNames) {
    const row = await prisma.category.upsert({
      where: { name },
      create: { name },
      update: {},
    })
    categoryByName[name] = row.id
  }

  const companyDefs = [
    { name: 'hera.', code: 'HERA' },
    { name: 'GSK', code: 'GSK' },
  ]
  const companyByName: Record<string, string> = {}
  for (const company of companyDefs) {
    const row = await prisma.company.upsert({
      where: { name: company.name },
      create: company,
      update: { code: company.code },
    })
    companyByName[company.name] = row.id
  }

  const products = [
    { storeCode: 'ALI', sku: 'HER-CAL-090', barcode: '8901001001090', name: 'Calcium Care', genericName: 'Calcium carbonate', strength: '600mg', category: 'Supplements', price: 29, unitLabel: '90 tablets', stock: 128, imageUrl: '/uploads/products/HER-CAL-090.jpg', description: 'Calcium with vitamin D3 for bone strength and everyday muscle support.' },
    { storeCode: 'ALI', sku: 'HER-WMV-060', barcode: '8901001001060', name: 'Women Multivitamin', genericName: 'Multivitamin', strength: 'Daily', category: 'Vitamins', price: 29.99, unitLabel: '60 capsules', stock: 86, imageUrl: '/uploads/products/HER-WMV-060.jpg', description: 'Daily multivitamin for energy, immunity, and hair, skin, and nails.' },
    { storeCode: 'ALI', sku: 'HER-YAK-020', barcode: '8901001001020', name: 'Yakapsule 500mg', genericName: 'Paracetamol', strength: '500mg', category: 'Medicines', price: 18.5, unitLabel: '20 tablets', stock: 240, imageUrl: '/uploads/products/HER-YAK-020.jpg', description: 'Fast-acting relief for mild fever and headaches.' },
    // Same-formula alternatives for scan / alternatives demos (Paracetamol family).
    { storeCode: 'ALI', sku: 'HER-PAN-020', barcode: '8901001002020', name: 'Panadol 500mg', brand: 'GSK', genericName: 'Paracetamol', strength: '500mg', category: 'Medicines', price: 22, unitLabel: '20 tablets', stock: 120, imageUrl: '/uploads/products/HER-YAK-020.jpg', description: 'Paracetamol 500mg tablets for fever and mild pain. Same active ingredient as Yakapsule.' },
    { storeCode: 'ALI', sku: 'HER-CALP-100', barcode: '8901001002100', name: 'Calpol Syrup', brand: 'GSK', genericName: 'Paracetamol', strength: '120mg/5ml', category: 'Medicines', price: 19.5, unitLabel: '100ml syrup', stock: 45, imageUrl: '/uploads/products/HER-YAK-020.jpg', description: 'Paracetamol oral suspension — same formula, different strength and form.' },
    { storeCode: 'ALI', sku: 'HER-IMC-060', barcode: '8901001001061', name: 'Immune Boost C', genericName: 'Ascorbic acid', strength: '250mg', category: 'Vitamins', price: 24.5, unitLabel: '60 gummies', stock: 54, imageUrl: '/uploads/products/HER-IMC-060.jpg', description: 'Vitamin C gummies with zinc for year-round immune support.' },
    { storeCode: 'CTY', sku: 'HER-LOR-030', barcode: '8901002001030', name: 'Loradine 10mg', genericName: 'Loratadine', strength: '10mg', category: 'Medicines', price: 14.25, unitLabel: '30 tablets', stock: 42, rxRequired: true, imageUrl: '/uploads/products/HER-LOR-030.jpg', description: 'Non-drowsy allergy relief. Dispense against a valid prescription.' },
    { storeCode: 'ALI', sku: 'HER-LOR-030', barcode: '8901001001030', name: 'Loradine 10mg', genericName: 'Loratadine', strength: '10mg', category: 'Medicines', price: 13.5, unitLabel: '30 tablets', stock: 0, rxRequired: true, published: true, imageUrl: '/uploads/products/HER-LOR-030.jpg', description: 'Non-drowsy allergy relief. Dispense against a valid prescription.' },
    { storeCode: 'HCP', sku: 'HER-LOR-030', barcode: '8901003001030', name: 'Loradine 10mg', genericName: 'Loratadine', strength: '10mg', category: 'Medicines', price: 14.9, unitLabel: '30 tablets', stock: 18, rxRequired: true, imageUrl: '/uploads/products/HER-LOR-030.jpg', description: 'Non-drowsy allergy relief. Dispense against a valid prescription.' },
    { storeCode: 'CTY', sku: 'HER-YAK-020', barcode: '8901002001020', name: 'Yakapsule 500mg', genericName: 'Paracetamol', strength: '500mg', category: 'Medicines', price: 17.9, unitLabel: '20 tablets', stock: 80, imageUrl: '/uploads/products/HER-YAK-020.jpg', description: 'Fast-acting relief for mild fever and headaches.' },
    { storeCode: 'HCP', sku: 'HER-GLU-050', barcode: '8901003001050', name: 'Glucose Strips', genericName: 'Glucose oxidase strips', strength: 'N/A', category: 'Devices', price: 32.4, unitLabel: '50 count', stock: 6, imageUrl: '/uploads/products/HER-GLU-050.jpg', description: 'Blood glucose test strips.' },
    { storeCode: 'NEW', sku: 'HER-YAK-020', barcode: '8901004001020', name: 'Yakapsule 500mg', genericName: 'Paracetamol', strength: '500mg', category: 'Medicines', price: 16.5, unitLabel: '20 tablets', stock: 60, imageUrl: '/uploads/products/HER-YAK-020.jpg', description: 'Fast-acting relief for mild fever and headaches.' },
    { storeCode: 'NEW', sku: 'HER-CAL-090', barcode: '8901004001090', name: 'Calcium Care', genericName: 'Calcium carbonate', strength: '600mg', category: 'Supplements', price: 28, unitLabel: '90 tablets', stock: 40, imageUrl: '/uploads/products/HER-CAL-090.jpg', description: 'Calcium with vitamin D3 for bone strength.' },
  ]

  for (const product of products) {
    const storeId = stores[product.storeCode].id
    const brand = ('brand' in product && product.brand) || 'hera.'
    const categoryId = categoryByName[product.category] || null
    const companyId = companyByName[brand] || companyByName['hera.'] || null
    const created = await prisma.product.upsert({
      where: { storeId_sku: { storeId, sku: product.sku } },
      create: {
        storeId,
        sku: product.sku,
        barcode: product.barcode,
        name: product.name,
        brand,
        genericName: product.genericName,
        strength: product.strength,
        category: product.category,
        categoryId,
        companyId,
        price: dec(product.price),
        unitLabel: product.unitLabel,
        stock: product.stock,
        batch: 'CC-26',
        expiry: '12/27',
        rxRequired: product.rxRequired ?? false,
        published: product.published ?? true,
        imageUrl: product.imageUrl,
        description: product.description,
      },
      update: {
        name: product.name,
        brand,
        barcode: product.barcode,
        genericName: product.genericName,
        strength: product.strength,
        category: product.category,
        categoryId,
        companyId,
        unitLabel: product.unitLabel,
        description: product.description,
        price: dec(product.price),
        stock: product.stock,
        published: product.published ?? true,
        rxRequired: product.rxRequired ?? false,
      },
    })
    const batchCount = await prisma.inventoryBatch.count({ where: { productId: created.id } })
    if (batchCount === 0 && product.stock > 0) {
      await prisma.inventoryBatch.create({
        data: {
          productId: created.id,
          storeId,
          batchNumber: 'CC-26',
          quantity: product.stock,
          expiry: '12/27',
        },
      })
    }
  }

  for (const code of DEMO_CODES) {
    const store = stores[code]
    const ruleCount = await prisma.chargeRule.count({ where: { storeId: store.id, kind: 'DELIVERY' } })
    if (ruleCount === 0) {
      await prisma.chargeRule.createMany({
        data: [
          { storeId: store.id, kind: 'DELIVERY', label: 'Standard delivery', mode: 'FIXED', amount: dec(code === 'CTY' ? 4 : 3.5), deliveryType: 'standard', active: true },
          { storeId: store.id, kind: 'DELIVERY', label: 'Express delivery', mode: 'FIXED', amount: dec(code === 'CTY' ? 7 : 6.5), deliveryType: 'express', active: true },
          { storeId: store.id, kind: 'DELIVERY', label: 'Store pickup', mode: 'FIXED', amount: dec(0), deliveryType: 'pickup', active: true },
        ],
      })
    }
    const optionCount = await prisma.storeDeliveryOption.count({ where: { storeId: store.id } })
    if (optionCount === 0) {
      await prisma.storeDeliveryOption.createMany({
        data: [
          { storeId: store.id, type: 'standard', label: 'Standard', available: true, fee: dec(code === 'CTY' ? 4 : 3.5), etaMinutes: 60, deliveryArea: '' },
          { storeId: store.id, type: 'express', label: 'Express', available: true, fee: dec(code === 'CTY' ? 7 : 6.5), etaMinutes: 30, deliveryArea: '' },
          { storeId: store.id, type: 'pickup', label: 'Pickup', available: true, fee: dec(0), etaMinutes: 20, deliveryArea: '' },
        ],
      })
    } else {
      await prisma.storeDeliveryOption.updateMany({
        where: { storeId: store.id, type: { in: ['standard', 'express'] } },
        data: { available: true },
      })
    }
  }

  await prisma.setting.upsert({
    where: { id: 'default' },
    create: { id: 'default', mobileConfig: DEFAULT_MOBILE_CONFIG },
    update: {},
  })
  await prisma.promoCode.upsert({
    where: { code: 'HERA1' },
    create: { code: 'HERA1', label: 'Welcome discount', discount: dec(8.9), active: true },
    update: { active: true },
  })

  // Do not seed demo customer delivery addresses (avoids hardcoded city fallbacks).

  const customCount = await prisma.store.count({ where: { code: { notIn: [...DEMO_CODES] } } })
  console.log(`Seeded owner ava@hera.care / ${adminPassword}`)
  console.log(`Seeded NEW manager nina@hera.care / ${managerPassword} (NEW store only)`)
  console.log(`Seeded riders alex/sam/jamie/rio @hera.care / ${riderPassword}`)
  console.log(`Preserved ${customCount} user-created store(s) outside demo codes ${DEMO_CODES.join(', ')}`)
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (error) => {
    console.error(error)
    await prisma.$disconnect()
    process.exit(1)
  })
