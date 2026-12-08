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
