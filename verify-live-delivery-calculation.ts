import { PrismaClient } from "@prisma/client";
import { calculateCharges } from "./src/domain/charges.js";
import { getDeliveryEtaMinutes } from "./src/domain/deliveryEta.js";

const prisma = new PrismaClient();

const stores = [
  { id: "cmwvzvsid0000vh584vtgg8tq", name: "Ali Pharmacy" },
  { id: "cmwvzvsk20001vh58licbjo86", name: "City Pharmacy" },
  { id: "cmwvzvsk50002vh58wx848b72", name: "Health Care Pharmacy" },
  { id: "cmwvzvsk80003vh58qpvarkbn", name: "New Branch Pharmacy" },
];

const distances = [0, 3, 5, 10, 15, 30];

async function main() {
  let failures = 0;

  for (const store of stores) {
    const rules = await prisma.chargeRule.findMany({
      where: {
        storeId: store.id,
        kind: "DELIVERY",
        active: true,
      },
    });

    const chargeRules = rules.map(r => ({
      kind: r.kind,
      label: r.label,
      mode: r.mode,
      amount: Number(r.amount),
      percentBase: r.percentBase,
      deliveryType: r.deliveryType,
      minDistanceKm: r.minDistanceKm,
      maxDistanceKm: r.maxDistanceKm,
      perKmRate: r.perKmRate == null ? null : Number(r.perKmRate),
      active: r.active,
    }));

    console.log("\n===== LIVE CALCULATION:", store.name, "=====");

    const results = [];

    for (const type of ["standard", "express"] as const) {
      for (const distance of distances) {
        const quote = calculateCharges(0, type, chargeRules, distance);
        const eta = getDeliveryEtaMinutes(type, distance);

        const expectedFees = type === "standard"
          ? [100, 150, 200, 250, 300, 300]
          : [150, 200, 250, 300, 350, 350];

        const expectedEtas = type === "standard"
          ? [30, 45, 60, 75, 120, 120]
          : [20, 30, 40, 50, 75, 75];

        const index = distances.indexOf(distance);
        const fee = quote.deliveryCharge;
        const pass = fee === expectedFees[index] && eta === expectedEtas[index];

        if (!pass) failures++;

        results.push({
          type,
          distanceKm: distance,
          feePKR: fee,
          etaMinutes: eta,
          result: pass ? "PASS" : "FAIL",
        });
      }
    }

    console.table(results);

    for (const distance of [30.01, 31]) {
      let rejected = false;

      try {
        calculateCharges(0, "standard", chargeRules, distance);
      } catch {
        rejected = true;
      }

      if (!rejected) failures++;

      console.log(
        `${distance} km over-limit test: ${rejected ? "PASS - REJECTED" : "FAIL - ACCEPTED"}`
      );
    }

    const pickup = calculateCharges(0, "pickup", chargeRules, null);
    const pickupEta = getDeliveryEtaMinutes("pickup", null);
    const pickupPass = pickup.deliveryCharge === 0 && pickupEta === 20;

    if (!pickupPass) failures++;

    console.log(
      `Pickup test: ${pickupPass ? "PASS" : "FAIL"} | Fee Rs ${pickup.deliveryCharge} | ETA ${pickupEta} min`
    );
  }

  console.log("\n====================================");
  console.log(failures === 0
    ? "ALL LIVE DELIVERY CALCULATION TESTS PASSED."
    : `TEST FAILURES: ${failures}`);
  console.log("====================================");

  if (failures > 0) process.exitCode = 1;
}

main()
  .catch(error => {
    console.error("TEST ERROR:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });

