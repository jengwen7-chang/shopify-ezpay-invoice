/**
 * Each shop stores its own ezPay keys. Environment keys are ignored unless
 * single-store mode is explicitly turned on.
 */
export function singleStoreModeEnabled(env: {
  EZPAY_SINGLE_STORE_MODE?: string;
}): boolean {
  return env.EZPAY_SINGLE_STORE_MODE?.trim().toLowerCase() === "true";
}

export interface EzPayCredentialEnv {
  EZPAY_SINGLE_STORE_MODE?: string;
  EZPAY_ENVIRONMENT?: string;
  EZPAY_MERCHANT_ID?: string;
  EZPAY_HASH_KEY?: string;
  EZPAY_HASH_IV?: string;
}

export interface ShopCredentialRecord {
  ezpayMerchantId: string;
  ezpayHashKeyEnc: string;
  ezpayHashIvEnc: string;
}

/** Where issuance will read MerchantID / HashKey / HashIV from. */
export type CredentialSource = "database" | "single-store-env";

function envCredentialsComplete(env: EzPayCredentialEnv): boolean {
  return Boolean(
    env.EZPAY_MERCHANT_ID?.trim() &&
      env.EZPAY_HASH_KEY?.trim() &&
      env.EZPAY_HASH_IV?.trim(),
  );
}

/**
 * Database keys always win. A complete env set is used only when
 * `EZPAY_SINGLE_STORE_MODE=true`. Otherwise env keys are ignored, so one
 * host cannot silently invoice every installed shop with the same merchant.
 */
export function selectCredentialSource(
  record: ShopCredentialRecord | null,
  env: EzPayCredentialEnv,
): CredentialSource | null {
  if (
    record &&
    record.ezpayMerchantId.trim() &&
    record.ezpayHashKeyEnc &&
    record.ezpayHashIvEnc
  ) {
    return "database";
  }
  if (singleStoreModeEnabled(env) && envCredentialsComplete(env)) {
    return "single-store-env";
  }
  return null;
}

/**
 * Whether the shop can call ezPay. This must stay aligned with
 * `selectCredentialSource`, which issuance uses.
 */
export function credentialAvailability(
  record: ShopCredentialRecord,
  env: EzPayCredentialEnv,
): {
  ezpayMerchantId: string;
  hasHashKey: boolean;
  hasHashIv: boolean;
  configured: boolean;
  source: CredentialSource | null;
} {
  const source = selectCredentialSource(record, env);
  const storedKey = Boolean(record.ezpayHashKeyEnc);
  const storedIv = Boolean(record.ezpayHashIvEnc);
  if (source === "single-store-env") {
    return {
      ezpayMerchantId: env.EZPAY_MERCHANT_ID?.trim() ?? "",
      hasHashKey: storedKey,
      hasHashIv: storedIv,
      configured: true,
      source,
    };
  }
  return {
    ezpayMerchantId: record.ezpayMerchantId.trim(),
    hasHashKey: storedKey,
    hasHashIv: storedIv,
    configured: source === "database",
    source,
  };
}

/**
 * Field checks for the settings form.
 * Empty HashKey / HashIV means "keep the current value", not an error.
 * Returns a message the page can show, instead of throwing.
 */
export function settingsCredentialError(
  hashKey: string,
  hashIv: string,
): string | null {
  if (hashKey && Buffer.byteLength(hashKey, "utf8") !== 32) {
    return "HashKey 長度必須為 32 bytes（請確認 ezPay 後台 API 串接設定）";
  }
  if (hashIv && Buffer.byteLength(hashIv, "utf8") !== 16) {
    return "HashIV 長度必須為 16 bytes（請確認 ezPay 後台 API 串接設定）";
  }
  return null;
}
