/**
 * Whether the shop can call ezPay. Database keys win; otherwise a complete
 * env fallback (merchant id + HashKey + HashIV) still counts, even after the
 * merchant id has been saved in the database without the secrets.
 */
export function credentialAvailability(
  record: {
    ezpayMerchantId: string;
    ezpayHashKeyEnc: string;
    ezpayHashIvEnc: string;
  },
  env: {
    EZPAY_MERCHANT_ID?: string;
    EZPAY_HASH_KEY?: string;
    EZPAY_HASH_IV?: string;
  },
): {
  ezpayMerchantId: string;
  hasHashKey: boolean;
  hasHashIv: boolean;
  configured: boolean;
} {
  const envReady = Boolean(
    env.EZPAY_MERCHANT_ID?.trim() &&
      env.EZPAY_HASH_KEY?.trim() &&
      env.EZPAY_HASH_IV?.trim(),
  );
  const hasHashKey = Boolean(record.ezpayHashKeyEnc) || envReady;
  const hasHashIv = Boolean(record.ezpayHashIvEnc) || envReady;
  const ezpayMerchantId =
    record.ezpayMerchantId.trim() || env.EZPAY_MERCHANT_ID?.trim() || "";
  return {
    ezpayMerchantId,
    hasHashKey,
    hasHashIv,
    configured: Boolean(ezpayMerchantId && hasHashKey && hasHashIv),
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
