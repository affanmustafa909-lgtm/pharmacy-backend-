BEGIN;

CREATE TYPE "PaymentTxnStatus" AS ENUM (
    'pending',
    'processing',
    'succeeded',
    'failed'
);

CREATE TABLE "CheckoutGroup" (
    "id" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "deliveryType" TEXT NOT NULL,
    "paymentLabel" TEXT NOT NULL,
    "paymentTransactionId" TEXT,
    "recipientName" TEXT NOT NULL DEFAULT '',
    "recipientPhone" TEXT NOT NULL DEFAULT '',
    "addressLine" TEXT NOT NULL DEFAULT '',
    "addressJson" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "CheckoutGroup_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PaymentTransaction" (
    "id" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "customerId" TEXT NOT NULL,
    "amount" DECIMAL(12,2) NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "method" TEXT NOT NULL,
    "status" "PaymentTxnStatus" NOT NULL DEFAULT 'pending',
    "cardLast4" TEXT NOT NULL DEFAULT '',
    "cardBrand" TEXT NOT NULL DEFAULT '',
    "cardholderName" TEXT NOT NULL DEFAULT '',
    "failureCode" TEXT NOT NULL DEFAULT '',
    "failureMessage" TEXT NOT NULL DEFAULT '',
    "idempotencyKey" TEXT NOT NULL,
    "orderNumber" TEXT NOT NULL DEFAULT '',
    "paidAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "PaymentTransaction_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CheckoutGroup_idempotencyKey_key"
    ON "CheckoutGroup"("idempotencyKey");

CREATE UNIQUE INDEX "CheckoutGroup_paymentTransactionId_key"
    ON "CheckoutGroup"("paymentTransactionId");

CREATE INDEX "CheckoutGroup_customerId_createdAt_idx"
    ON "CheckoutGroup"("customerId", "createdAt");

CREATE UNIQUE INDEX "PaymentTransaction_transactionId_key"
    ON "PaymentTransaction"("transactionId");

CREATE UNIQUE INDEX "PaymentTransaction_idempotencyKey_key"
    ON "PaymentTransaction"("idempotencyKey");

CREATE INDEX "PaymentTransaction_customerId_createdAt_idx"
    ON "PaymentTransaction"("customerId", "createdAt");

CREATE INDEX "PaymentTransaction_status_createdAt_idx"
    ON "PaymentTransaction"("status", "createdAt");

CREATE INDEX "PaymentTransaction_method_createdAt_idx"
    ON "PaymentTransaction"("method", "createdAt");

CREATE INDEX "Order_checkoutGroupId_idx"
    ON "Order"("checkoutGroupId");

CREATE INDEX "Order_paymentTransactionId_idx"
    ON "Order"("paymentTransactionId");

ALTER TABLE "CheckoutGroup"
    ADD CONSTRAINT "CheckoutGroup_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "CheckoutGroup"
    ADD CONSTRAINT "CheckoutGroup_paymentTransactionId_fkey"
    FOREIGN KEY ("paymentTransactionId") REFERENCES "PaymentTransaction"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "PaymentTransaction"
    ADD CONSTRAINT "PaymentTransaction_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "User"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Order"
    ADD CONSTRAINT "Order_checkoutGroupId_fkey"
    FOREIGN KEY ("checkoutGroupId") REFERENCES "CheckoutGroup"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "Order"
    ADD CONSTRAINT "Order_paymentTransactionId_fkey"
    FOREIGN KEY ("paymentTransactionId") REFERENCES "PaymentTransaction"("id")
    ON DELETE SET NULL ON UPDATE CASCADE;

COMMIT;
