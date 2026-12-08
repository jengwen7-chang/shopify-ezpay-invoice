import prisma from "~/db.server";
import { decryptSecret, encryptSecret } from "./crypto-store.server";
import type { EzPayConfig, EzPayEnvironment } from "./ezpay/types";

export interface ShopSettingsView {
  shop: string;
  ezpayEnvironment: EzPayEnvironment;
  ezpayMerchantId: string;
  hasHashKey: boolean;
  hasHashIv: boolean;
  autoIssueTrigger: string;
  issueMode: string;
  scheduleDays: number;
  autoVoidOnCancel: boolean;
  autoAllowanceOnRefund: boolean;
  defaultTaxType: string;
  defaultTaxRate: number;
  defaultB2cCarrierMode: string;
  enableBarcodeVerify: boolean;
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
  defaultB2cCarrierMode: string;
  enableBarcodeVerify: boolean;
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
  const envFallbackUsed =
    !record.ezpayMerchantId && Boolean(process.env.EZPAY_MERCHANT_ID);

  return {
    shop: record.shop,
    ezpayEnvironment:
      record.ezpayEnvironment === "production" ? "production" : "sandbox",
    ezpayMerchantId:
      record.ezpayMerchantId || process.env.EZPAY_MERCHANT_ID?.trim() || "",
    hasHashKey:
      Boolean(record.ezpayHashKeyEnc) ||
      (envFallbackUsed && Boolean(process.env.EZPAY_HASH_KEY)),
    hasHashIv:
      Boolean(record.ezpayHashIvEnc) ||
      (envFallbackUsed && Boolean(process.env.EZPAY_HASH_IV)),
    autoIssueTrigger: record.autoIssueTrigger,
    issueMode: record.issueMode,
    scheduleDays: record.scheduleDays,
    autoVoidOnCancel: record.autoVoidOnCancel,
    autoAllowanceOnRefund: record.autoAllowanceOnRefund,
    defaultTaxType: record.defaultTaxType,
    defaultTaxRate: record.defaultTaxRate,
    defaultB2cCarrierMode: record.defaultB2cCarrierMode,
    enableBarcodeVerify: record.enableBarcodeVerify,
  };
}

export async function saveShopSettings(
  shop: string,
  input: SaveShopSettingsInput,
): Promise<void> {
  const current = await getOrCreateShopSettings(shop);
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
      defaultB2cCarrierMode: input.defaultB2cCarrierMode,
      enableBarcodeVerify: input.enableBarcodeVerify,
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
      defaultB2cCarrierMode: input.defaultB2cCarrierMode,
      enableBarcodeVerify: input.enableBarcodeVerify,
    },
  });
}

export async function getDecryptedEzPayConfig(
  shop: string,
): Promise<EzPayConfig | null> {
  const record = await prisma.shopSettings.findUnique({ where: { shop } });

  if (
    record &&
    record.ezpayMerchantId.trim() &&
    record.ezpayHashKeyEnc &&
    record.ezpayHashIvEnc
  ) {
    return {
      environment:
        record.ezpayEnvironment === "production" ? "production" : "sandbox",
      merchantId: record.ezpayMerchantId.trim(),
      hashKey: decryptSecret(record.ezpayHashKeyEnc),
      hashIv: decryptSecret(record.ezpayHashIvEnc),
    };
  }

  // Optional local/dev env fallback
  const envMerchantId = process.env.EZPAY_MERCHANT_ID?.trim();
  const envHashKey = process.env.EZPAY_HASH_KEY?.trim();
  const envHashIv = process.env.EZPAY_HASH_IV?.trim();
  if (envMerchantId && envHashKey && envHashIv) {
    return {
      environment:
        process.env.EZPAY_ENVIRONMENT === "production" ? "production" : "sandbox",
      merchantId: envMerchantId,
      hashKey: envHashKey,
      hashIv: envHashIv,
    };
  }

  return null;
}
