-- One Shopify order keeps a single current invoice row (activeSlot), and
-- ezPay's own invoice number / transaction number are unique.
-- Existing MerchantOrderNo values, including legacy SH…_2 / SH…_3 retries,
-- are not rewritten. Empty strings become NULL so several "no number yet"
-- rows can coexist. If a number was stored twice, the newest row keeps it.
--
-- This app's container still applies schema with `prisma db push` after
-- `node scripts/prepare-invoice-db.mjs`. This file is the same change for
-- review. SQLite ADD COLUMN is not idempotent; do not run it twice.

UPDATE "InvoiceRecord" SET "invoiceNumber" = NULL WHERE "invoiceNumber" = '';
UPDATE "InvoiceRecord" SET "invoiceTransNo" = NULL WHERE "invoiceTransNo" = '';

-- Newest row keeps a duplicated invoice number or ezPay transaction number.
UPDATE "InvoiceRecord"
SET "invoiceNumber" = NULL,
    "lastErrorCode" = COALESCE("lastErrorCode", 'LEGACY_DUPLICATE_NUMBER'),
    "lastErrorMessage" = COALESCE("lastErrorMessage", '同一發票號碼在舊資料裡出現一次以上。較新的一筆保留號碼，這一筆請到 ezPay 後台核對。')
WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id",
           ROW_NUMBER() OVER (
             PARTITION BY "invoiceNumber"
             ORDER BY "updatedAt" DESC, "createdAt" DESC
           ) AS rn
    FROM "InvoiceRecord"
    WHERE "invoiceNumber" IS NOT NULL
  ) WHERE rn > 1
);

UPDATE "InvoiceRecord"
SET "invoiceTransNo" = NULL,
    "lastErrorCode" = COALESCE("lastErrorCode", 'LEGACY_DUPLICATE_NUMBER'),
    "lastErrorMessage" = COALESCE("lastErrorMessage", '同一 ezPay 交易序號在舊資料裡出現一次以上。較新的一筆保留序號，這一筆請到 ezPay 後台核對。')
WHERE "id" IN (
  SELECT "id" FROM (
    SELECT "id",
           ROW_NUMBER() OVER (
             PARTITION BY "invoiceTransNo"
             ORDER BY "updatedAt" DESC, "createdAt" DESC
           ) AS rn
    FROM "InvoiceRecord"
    WHERE "invoiceTransNo" IS NOT NULL
  ) WHERE rn > 1
);

ALTER TABLE "InvoiceRecord" ADD COLUMN "activeSlot" TEXT;

CREATE UNIQUE INDEX "InvoiceRecord_invoiceNumber_key" ON "InvoiceRecord"("invoiceNumber");
CREATE UNIQUE INDEX "InvoiceRecord_invoiceTransNo_key" ON "InvoiceRecord"("invoiceTransNo");
CREATE UNIQUE INDEX "InvoiceRecord_activeSlot_key" ON "InvoiceRecord"("activeSlot");
CREATE INDEX "InvoiceRecord_status_updatedAt_idx" ON "InvoiceRecord"("status", "updatedAt");

CREATE TABLE "InvoiceIssueLock" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "shopifyOrderId" TEXT NOT NULL,
    "owner" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE UNIQUE INDEX "InvoiceIssueLock_shop_shopifyOrderId_key" ON "InvoiceIssueLock"("shop", "shopifyOrderId");
