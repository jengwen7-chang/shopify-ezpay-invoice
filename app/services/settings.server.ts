import prisma from "~/db.server";
import { decryptSecret, encryptSecret } from "./crypto-store.server";
import type { EzPayConfig, EzPayEnvironment } from "./ezpay/types";
import {
  credentialAvailability,
  selectCredentialSource,
} from "./settings-form";
import {
  assertCustomsClearance,
  assertIssueSchedule,
  assertTaxSettings,
  environmentSwitchMessage,
  SettingsValidationError,
} from "./settings-rules";

export interface ShopSettingsView {
  shop: string;
  ezpayEnvironment: EzPayEnvironment;
  ezpayMerchantId: string;
  hasHashKey: boolean;
  hasHashIv: boolean;
  configured: boolean;
  autoIssueTrigger: string;
  issueMode: string;
  scheduleDays: number;
  autoVoidOnCancel: boolean;
  autoAllowanceOnRefund: boolean;
  defaultTaxType: string;
  defaultTaxRate: number;
  defaultCustomsClearance: string;
  defaultB2cCarrierMode: string;
  enableBarcodeVerify: boolean;
  b2cAllowanceConfirmMode: string;
  b2bAllowanceConfirmMode: string;
  issuePausedReason: string | null;
  giftCardInvoiceMode: string;
  tipHandling: string;
  redactMode: string;
  mixedTaxEnabled: boolean;
  verifyBarcodeBeforeIssue: boolean;
  lastReconcileAt: string | null;
  lastReconcileJson: string | null;
}

export interface SaveShopSettingsInput {
  ezpayEnvironment: EzPayEnvironment;
  ezpayMerchantId: string;
  ezpayHashKey?: string;
  ezpayHashIv?: string;
  autoIssueTrigger: string;
  issueMode: string;
  scheduleDays: number;
  autoVoidOnCancel: boolean;
  autoAllowanceOnRefund: boolean;
  defaultTaxType: string;
  defaultTaxRate: number;
  defaultCustomsClearance: string;
  defaultB2cCarrierMode: string;
  enableBarcodeVerify: boolean;
  b2cAllowanceConfirmMode: string;
  b2bAllowanceConfirmMode: string;
  giftCardInvoiceMode: string;
  tipHandling: string;
  redactMode: string;
  mixedTaxEnabled: boolean;
  verifyBarcodeBeforeIssue: boolean;
  confirmEnvironmentSwitch?: boolean;
}

export async function getOrCreateShopSettings(shop: string) {
  const existing = await prisma.shopSettings.findUnique({ where: { shop } });
  if (existing) {
    return existing;
  }
  return prisma.shopSettings.create({
    data: { shop },
  });
}

export async function getShopSettingsView(shop: string): Promise<ShopSettingsView> {
  const record = await getOrCreateShopSettings(shop);
  const credentials = credentialAvailability(record, process.env);

  return {
    shop: record.shop,
    ezpayEnvironment:
      record.ezpayEnvironment === "production" ? "production" : "sandbox",
    ezpayMerchantId: credentials.ezpayMerchantId,
    hasHashKey: credentials.hasHashKey,
    hasHashIv: credentials.hasHashIv,
    configured: credentials.configured,
    autoIssueTrigger: record.autoIssueTrigger,
    issueMode: record.issueMode,
    scheduleDays: record.scheduleDays,
    autoVoidOnCancel: record.autoVoidOnCancel,
    autoAllowanceOnRefund: record.autoAllowanceOnRefund,
    defaultTaxType: record.defaultTaxType,
    defaultTaxRate: record.defaultTaxRate,
    defaultCustomsClearance: record.defaultCustomsClearance,
    defaultB2cCarrierMode: record.defaultB2cCarrierMode,
    enableBarcodeVerify: record.enableBarcodeVerify,
    b2cAllowanceConfirmMode: record.b2cAllowanceConfirmMode,
    b2bAllowanceConfirmMode: record.b2bAllowanceConfirmMode,
    issuePausedReason: record.issuePausedReason,
    giftCardInvoiceMode: record.giftCardInvoiceMode,
    tipHandling: record.tipHandling,
    redactMode: record.redactMode,
    mixedTaxEnabled: record.mixedTaxEnabled,
    verifyBarcodeBeforeIssue: record.verifyBarcodeBeforeIssue,
    lastReconcileAt: record.lastReconcileAt?.toISOString() ?? null,
    lastReconcileJson: record.lastReconcileJson,
  };
}

export async function saveShopSettings(
  shop: string,
  input: SaveShopSettingsInput,
): Promise<void> {
  assertTaxSettings(input.defaultTaxType, input.defaultTaxRate);
  assertCustomsClearance(input.defaultTaxType, input.defaultCustomsClearance || "");
  assertIssueSchedule({
    issueMode: input.issueMode,
    scheduleDays: input.scheduleDays,
  });
  const current = await getOrCreateShopSettings(shop);
  if (
    input.ezpayEnvironment !== current.ezpayEnvironment &&
    !input.confirmEnvironmentSwitch
  ) {
    throw new SettingsValidationError(environmentSwitchMessage());
  }
  const hashKeyEnc =
    input.ezpayHashKey && input.ezpayHashKey.trim().length > 0
      ? encryptSecret(input.ezpayHashKey.trim())
      : current.ezpayHashKeyEnc;
  const hashIvEnc =
    input.ezpayHashIv && input.ezpayHashIv.trim().length > 0
      ? encryptSecret(input.ezpayHashIv.trim())
      : current.ezpayHashIvEnc;

  await prisma.shopSettings.upsert({
    where: { shop },
    create: {
      shop,
      ezpayEnvironment: input.ezpayEnvironment,
      ezpayMerchantId: input.ezpayMerchantId.trim(),
      ezpayHashKeyEnc: hashKeyEnc,
      ezpayHashIvEnc: hashIvEnc,
      autoIssueTrigger: input.autoIssueTrigger,
      issueMode: input.issueMode,
      scheduleDays: Math.max(1, Math.min(30, Math.round(input.scheduleDays || 7))),
      autoVoidOnCancel: input.autoVoidOnCancel,
      autoAllowanceOnRefund: input.autoAllowanceOnRefund,
      defaultTaxType: input.defaultTaxType,
      defaultTaxRate: input.defaultTaxRate,
      defaultCustomsClearance: input.defaultCustomsClearance,
      defaultB2cCarrierMode: input.defaultB2cCarrierMode,
      enableBarcodeVerify: input.enableBarcodeVerify,
      b2cAllowanceConfirmMode: input.b2cAllowanceConfirmMode,
      b2bAllowanceConfirmMode: input.b2bAllowanceConfirmMode,
      giftCardInvoiceMode: input.giftCardInvoiceMode,
      tipHandling: input.tipHandling,
      redactMode: input.redactMode,
      mixedTaxEnabled: input.mixedTaxEnabled,
      verifyBarcodeBeforeIssue: input.verifyBarcodeBeforeIssue,
    },
    update: {
      ezpayEnvironment: input.ezpayEnvironment,
      ezpayMerchantId: input.ezpayMerchantId.trim(),
      ezpayHashKeyEnc: hashKeyEnc,
      ezpayHashIvEnc: hashIvEnc,
      autoIssueTrigger: input.autoIssueTrigger,
      issueMode: input.issueMode,
      scheduleDays: Math.max(1, Math.min(30, Math.round(input.scheduleDays || 7))),
      autoVoidOnCancel: input.autoVoidOnCancel,
      autoAllowanceOnRefund: input.autoAllowanceOnRefund,
      defaultTaxType: input.defaultTaxType,
      defaultTaxRate: input.defaultTaxRate,
      defaultCustomsClearance: input.defaultCustomsClearance,
      defaultB2cCarrierMode: input.defaultB2cCarrierMode,
      enableBarcodeVerify: input.enableBarcodeVerify,
      b2cAllowanceConfirmMode: input.b2cAllowanceConfirmMode,
      b2bAllowanceConfirmMode: input.b2bAllowanceConfirmMode,
      giftCardInvoiceMode: input.giftCardInvoiceMode,
      tipHandling: input.tipHandling,
      redactMode: input.redactMode,
      mixedTaxEnabled: input.mixedTaxEnabled,
      verifyBarcodeBeforeIssue: input.verifyBarcodeBeforeIssue,
    },
  });
}

export async function getDecryptedEzPayConfig(
  shop: string,
): Promise<EzPayConfig | null> {
  const record = await prisma.shopSettings.findUnique({ where: { shop } });
  const source = selectCredentialSource(record, process.env);

  if (source === "database" && record) {
    return {
      environment:
        record.ezpayEnvironment === "production" ? "production" : "sandbox",
      merchantId: record.ezpayMerchantId.trim(),
      hashKey: decryptSecret(record.ezpayHashKeyEnc),
      hashIv: decryptSecret(record.ezpayHashIvEnc),
    };
  }

  if (source === "single-store-env") {
    return {
      environment:
        process.env.EZPAY_ENVIRONMENT === "production" ? "production" : "sandbox",
      merchantId: process.env.EZPAY_MERCHANT_ID!.trim(),
      hashKey: process.env.EZPAY_HASH_KEY!.trim(),
      hashIv: process.env.EZPAY_HASH_IV!.trim(),
    };
  }

  return null;
}
