-- Fix-list columns. SQLite ADD COLUMN is not idempotent; do not run this twice.
-- `prisma db push` applies the same shape on Docker startup.
-- autoVoidOnCancel's new default is true for newly created shops.
-- Existing rows keep the boolean already stored.

ALTER TABLE "ShopSettings" ADD COLUMN "defaultCustomsClearance" TEXT NOT NULL DEFAULT '';
ALTER TABLE "ShopSettings" ADD COLUMN "b2cAllowanceConfirmMode" TEXT NOT NULL DEFAULT 'immediate';
ALTER TABLE "ShopSettings" ADD COLUMN "b2bAllowanceConfirmMode" TEXT NOT NULL DEFAULT 'immediate';
ALTER TABLE "ShopSettings" ADD COLUMN "issuePausedReason" TEXT;
ALTER TABLE "ShopSettings" ADD COLUMN "giftCardInvoiceMode" TEXT NOT NULL DEFAULT 'include';
ALTER TABLE "ShopSettings" ADD COLUMN "tipHandling" TEXT NOT NULL DEFAULT 'include_in_total';
ALTER TABLE "ShopSettings" ADD COLUMN "redactMode" TEXT NOT NULL DEFAULT 'current';
ALTER TABLE "ShopSettings" ADD COLUMN "mixedTaxEnabled" BOOLEAN NOT NULL DEFAULT 0;
ALTER TABLE "ShopSettings" ADD COLUMN "verifyBarcodeBeforeIssue" BOOLEAN NOT NULL DEFAULT 0;
ALTER TABLE "ShopSettings" ADD COLUMN "invoiceChannelBackfilled" BOOLEAN NOT NULL DEFAULT 0;
ALTER TABLE "ShopSettings" ADD COLUMN "lastReconcileAt" DATETIME;
ALTER TABLE "ShopSettings" ADD COLUMN "lastReconcileJson" TEXT;

ALTER TABLE "InvoiceRecord" ADD COLUMN "environment" TEXT NOT NULL DEFAULT 'sandbox';
ALTER TABLE "InvoiceRecord" ADD COLUMN "merchantId" TEXT NOT NULL DEFAULT '';
ALTER TABLE "InvoiceRecord" ADD COLUMN "printedAt" DATETIME;
ALTER TABLE "InvoiceRecord" ADD COLUMN "warningCode" TEXT;
ALTER TABLE "InvoiceRecord" ADD COLUMN "voidRetryCount" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "InvoiceRecord" ADD COLUMN "voidRetryAfter" DATETIME;

DROP INDEX IF EXISTS "InvoiceRecord_merchantOrderNo_key";
CREATE UNIQUE INDEX "InvoiceRecord_environment_merchantId_merchantOrderNo_key"
  ON "InvoiceRecord"("environment", "merchantId", "merchantOrderNo");
