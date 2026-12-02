const { PrismaClient } = require("@prisma/client");

async function main() {
  const prisma = new PrismaClient();

  try {
    console.log("\n===== PRISMA TABLE TESTS =====");

    const results = await Promise.all([
      prisma.customerFavorite.count(),
      prisma.supplier.count(),
      prisma.purchaseInvoice.count(),
      prisma.purchaseLine.count(),
      prisma.supplierPayment.count(),
      prisma.stockTransfer.count(),
    ]);

    console.table([
      { table: "CustomerFavorite", accessible: true, records: results[0] },
      { table: "Supplier", accessible: true, records: results[1] },
      { table: "PurchaseInvoice", accessible: true, records: results[2] },
      { table: "PurchaseLine", accessible: true, records: results[3] },
      { table: "SupplierPayment", accessible: true, records: results[4] },
      { table: "StockTransfer", accessible: true, records: results[5] },
    ]);

    console.log("\n===== FAVORITES API AUTH CHECK =====");

    const response = await fetch("http://localhost:4000/favorites/mine");

    console.log("HTTP Status:", response.status);
    console.log("Response:", await response.text());

    if (response.status === 401) {
      console.log("Expected result: Authentication is required.");
    } else {
      console.log("Review the response above.");
    }

  } finally {
    await prisma.$disconnect();
  }
}

main().catch(error => {
  console.error("\nSMOKE TEST FAILED:");
  console.error(error);
  process.exit(1);
});
