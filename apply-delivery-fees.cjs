const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();

const targets = [
  { id: "cmwvzvsid0000vh584vtgg8tq", name: "Ali Pharmacy" },
  { id: "cmwvzvsk20001vh58licbjo86", name: "City Pharmacy" },
  { id: "cmwvzvsk50002vh58wx848b72", name: "Health Care Pharmacy" },
  { id: "cmwvzvsk80003vh58qpvarkbn", name: "New Branch Pharmacy" },
];

const tiers = [
  { min: 0, max: 3, standard: 100, express: 150 },
  { min: 3, max: 5, standard: 150, express: 200 },
  { min: 5, max: 10, standard: 200, express: 250 },
  { min: 10, max: 15, standard: 250, express: 300 },
  { min: 15, max: 30.01, standard: 300, express: 350 },
];

async function main() {
  console.log("Starting delivery-fee database transaction...");

  const result = await prisma.$transaction(async (tx) => {
    const summary = [];

    for (const target of targets) {
      const store = await tx.store.findUnique({
        where: { id: target.id },
      });

      if (!store || store.name !== target.name) {
        throw new Error(`Store validation failed: ${target.name}`);
      }

      const rules = await tx.chargeRule.findMany({
        where: {
          storeId: target.id,
          kind: "DELIVERY",
          active: true,
        },
      });

      const standardRules = rules.filter(r => r.deliveryType === "standard");
      const expressRules = rules.filter(r => r.deliveryType === "express");
      const pickupRules = rules.filter(r => r.deliveryType === "pickup");

      if (
        standardRules.length !== 1 ||
        expressRules.length !== 1 ||
        pickupRules.length !== 1
      ) {
        throw new Error(
          `Expected exactly one active Standard, Express and Pickup rule for ${target.name}. Nothing committed.`
        );
      }

      const oldRules = [
        { type: "standard", rule: standardRules[0] },
        { type: "express", rule: expressRules[0] },
      ];

      for (const item of oldRules) {
        if (
          item.rule.minDistanceKm !== null ||
          item.rule.maxDistanceKm !== null
        ) {
          throw new Error(
            `Existing ${item.type} rule is already distance-based for ${target.name}. Nothing committed.`
          );
        }
      }

      for (const item of oldRules) {
        const type = item.type;
        const oldRule = item.rule;

        for (let i = 0; i < tiers.length; i++) {
          const tier = tiers[i];
          const amount = tier[type];

          const data = {
            label: `${type === "standard" ? "Standard" : "Express"} delivery (${tier.min}-${tier.max} km)`,
            amount: String(amount),
            minDistanceKm: tier.min,
            maxDistanceKm: tier.max,
            perKmRate: null,
            percentBase: null,
          };

          if (i === 0) {
            await tx.chargeRule.update({
              where: { id: oldRule.id },
              data,
            });
          } else {
            await tx.chargeRule.create({
              data: {
                storeId: target.id,
                serviceId: oldRule.serviceId,
                kind: oldRule.kind,
                mode: oldRule.mode,
                deliveryType: type,
                active: true,
                ...data,
              },
            });
          }
        }
      }

      await tx.store.update({
        where: { id: target.id },
        data: { maxDeliveryDistanceKm: 30 },
      });

      const standardOption = await tx.storeDeliveryOption.updateMany({
        where: { storeId: target.id, type: "standard" },
        data: { fee: "100", etaMinutes: 30 },
      });

      const expressOption = await tx.storeDeliveryOption.updateMany({
        where: { storeId: target.id, type: "express" },
        data: { fee: "150", etaMinutes: 20 },
      });

      if (standardOption.count !== 1 || expressOption.count !== 1) {
        throw new Error(
          `Delivery option validation failed for ${target.name}. Nothing committed.`
        );
      }

      const verifyRules = await tx.chargeRule.findMany({
        where: {
          storeId: target.id,
          kind: "DELIVERY",
          active: true,
          deliveryType: { in: ["standard", "express"] },
        },
        orderBy: [
          { deliveryType: "asc" },
          { minDistanceKm: "asc" },
        ],
      });

      if (verifyRules.length !== 10) {
        throw new Error(`Slab verification failed for ${target.name}.`);
      }

      const verifyStore = await tx.store.findUnique({
        where: { id: target.id },
      });

      if (verifyStore.maxDeliveryDistanceKm !== 30) {
        throw new Error(`Distance limit verification failed for ${target.name}.`);
      }

      summary.push({
        store: target.name,
        standardSlabs: verifyRules.filter(r => r.deliveryType === "standard").length,
        expressSlabs: verifyRules.filter(r => r.deliveryType === "express").length,
        maxDistanceKm: verifyStore.maxDeliveryDistanceKm,
      });
    }

    return summary;
  }, { maxWait: 10000, timeout: 30000 });

  console.log("\nDATABASE TRANSACTION COMMITTED.");
  console.table(result);

  console.log("\n===== FINAL DELIVERY FEE SLABS =====");

  for (const target of targets) {
    const rules = await prisma.chargeRule.findMany({
      where: {
        storeId: target.id,
        kind: "DELIVERY",
        active: true,
        deliveryType: { in: ["standard", "express"] },
      },
      orderBy: [
        { deliveryType: "asc" },
        { minDistanceKm: "asc" },
      ],
    });

    console.log("\n" + target.name);
    console.table(rules.map(r => ({
      type: r.deliveryType,
      minKm: r.minDistanceKm,
      maxKm: r.maxDistanceKm,
      feePKR: String(r.amount),
    })));

    const options = await prisma.storeDeliveryOption.findMany({
      where: { storeId: target.id },
      orderBy: { type: "asc" },
    });

    console.log("DELIVERY OPTIONS:");
    console.table(options.map(o => ({
      type: o.type,
      feePKR: String(o.fee),
      etaMinutes: o.etaMinutes,
      available: o.available,
    })));
  }
}

main()
  .catch(error => {
    console.error("\nDATABASE UPDATE FAILED / ROLLED BACK:");
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
