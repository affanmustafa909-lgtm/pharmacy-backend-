DO $$ BEGIN
  CREATE TYPE "CreditAccountType" AS ENUM ('registered', 'walk_in');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "CreditAccountStatus" AS ENUM ('active', 'suspended');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  CREATE TYPE "CreditLedgerType" AS ENUM ('credit_sale', 'payment', 'return_credit', 'adjustment');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS "CustomerCreditAccount" (
  "id" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "customerId" TEXT,
  "customerType" "CreditAccountType" NOT NULL,
  "customerName" TEXT NOT NULL,
  "phone" TEXT NOT NULL,
  "address" TEXT NOT NULL DEFAULT '',
  "notes" TEXT NOT NULL DEFAULT '',
  "creditLimit" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "currentBalance" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "status" "CreditAccountStatus" NOT NULL DEFAULT 'active',
  "dueDays" INTEGER,
  "lastTransactionAt" TIMESTAMP(3),
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CustomerCreditAccount_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "CreditLedgerEntry" (
  "id" TEXT NOT NULL,
  "accountId" TEXT NOT NULL,
  "storeId" TEXT NOT NULL,
  "entryType" "CreditLedgerType" NOT NULL,
  "debit" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "credit" DECIMAL(12,2) NOT NULL DEFAULT 0,
  "balanceAfter" DECIMAL(12,2) NOT NULL,
  "paymentMethod" TEXT NOT NULL DEFAULT '',
  "receiptNumber" TEXT,
  "reference" TEXT NOT NULL DEFAULT '',
  "notes" TEXT NOT NULL DEFAULT '',
  "orderId" TEXT,
  "orderNumber" TEXT NOT NULL DEFAULT '',
  "salesReturnId" TEXT,
  "cashShiftId" TEXT,
  "requestId" TEXT,
  "dueDate" TIMESTAMP(3),
  "createdById" TEXT,
  "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CreditLedgerEntry_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "CustomerCreditAccount_storeId_customerId_key" ON "CustomerCreditAccount"("storeId", "customerId");
CREATE UNIQUE INDEX IF NOT EXISTS "CustomerCreditAccount_storeId_phone_key" ON "CustomerCreditAccount"("storeId", "phone");
CREATE INDEX IF NOT EXISTS "CustomerCreditAccount_storeId_status_idx" ON "CustomerCreditAccount"("storeId", "status");
CREATE INDEX IF NOT EXISTS "CustomerCreditAccount_storeId_currentBalance_idx" ON "CustomerCreditAccount"("storeId", "currentBalance");

CREATE UNIQUE INDEX IF NOT EXISTS "CreditLedgerEntry_receiptNumber_key" ON "CreditLedgerEntry"("receiptNumber");
CREATE UNIQUE INDEX IF NOT EXISTS "CreditLedgerEntry_requestId_key" ON "CreditLedgerEntry"("requestId");
CREATE INDEX IF NOT EXISTS "CreditLedgerEntry_accountId_occurredAt_idx" ON "CreditLedgerEntry"("accountId", "occurredAt");
CREATE INDEX IF NOT EXISTS "CreditLedgerEntry_storeId_occurredAt_idx" ON "CreditLedgerEntry"("storeId", "occurredAt");
CREATE INDEX IF NOT EXISTS "CreditLedgerEntry_orderId_idx" ON "CreditLedgerEntry"("orderId");

DO $$ BEGIN
  ALTER TABLE "CustomerCreditAccount"
    ADD CONSTRAINT "CustomerCreditAccount_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "CustomerCreditAccount"
    ADD CONSTRAINT "CustomerCreditAccount_customerId_fkey"
    FOREIGN KEY ("customerId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "CreditLedgerEntry"
    ADD CONSTRAINT "CreditLedgerEntry_accountId_fkey"
    FOREIGN KEY ("accountId") REFERENCES "CustomerCreditAccount"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

DO $$ BEGIN
  ALTER TABLE "CreditLedgerEntry"
    ADD CONSTRAINT "CreditLedgerEntry_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;
