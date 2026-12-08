export interface ValidationResult {
  valid: boolean;
  normalized: string;
  error?: string;
}

/**
 * Validate Taiwan Ministry of Finance Mobile Barcode (手機條碼):
 * - Total length: 8 characters
 * - Starts with `/` followed by 7 characters from `0-9A-Z+-.`
 * - Uppercase English letters only
 */
export function validateMobileBarcodeFormat(raw: string): ValidationResult {
  const normalized = raw.trim().toUpperCase();
  if (!/^\/[0-9A-Z+\-.]{7}$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      error: "手機條碼格式錯誤，須為 / 開頭加上 7 碼英數字或 + - .（共 8 碼）",
    };
  }
  return { valid: true, normalized };
}

/**
 * Validate Taiwan Citizen Digital Certificate Barcode (自然人憑證條碼):
 * - 2 uppercase English letters + 14 digits (16 characters total)
 */
export function validateCitizenCertFormat(raw: string): ValidationResult {
  const normalized = raw.trim().toUpperCase();
  if (!/^[A-Z]{2}\d{14}$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      error: "自然人憑證條碼格式錯誤，須為 2 碼大寫英文 + 14 碼數字（共 16 碼）",
    };
  }
  return { valid: true, normalized };
}

/**
 * Validate Taiwan Donation Love Code (愛心碼 / 捐贈碼):
 * - 3 to 7 digits only
 */
export function validateLoveCodeFormat(raw: string): ValidationResult {
  const normalized = raw.trim();
  if (!/^\d{3,7}$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      error: "捐贈碼格式錯誤，須為 3 至 7 碼純數字",
    };
  }
  return { valid: true, normalized };
}

/**
 * Validate Taiwan Unified Business Number (統一編號) using official Ministry of Finance checksum.
 * Supports both legacy divisor 10 and revised divisor 5 (effective April 2023).
 */
export function validateTaiwanUbn(raw: string): ValidationResult {
  const normalized = raw.trim();
  if (!/^\d{8}$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      error: "統一編號格式錯誤，須為 8 碼純數字",
    };
  }

  const weights = [1, 2, 1, 2, 1, 2, 4, 1];
  let sum = 0;
  for (let i = 0; i < 8; i += 1) {
    const product = Number(normalized[i]) * weights[i];
    sum += Math.floor(product / 10) + (product % 10);
  }

  const isDivisible = sum % 5 === 0 || (normalized[6] === "7" && (sum + 1) % 5 === 0);
  if (!isDivisible) {
    return {
      valid: false,
      normalized,
      error: "統一編號檢查碼不正確，請確認是否輸入錯誤",
    };
  }

  return { valid: true, normalized };
}

/**
 * Sanitize MerchantOrderNo to `[A-Za-z0-9_]` with max length 20.
 */
export function sanitizeMerchantOrderNo(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, "");
  if (!cleaned) {
    return `SH${Date.now().toString().slice(-12)}`;
  }
  return cleaned.slice(0, 20);
}

/**
 * Truncate invalidation reason to satisfy ezPay's limit:
 * max 6 CJK characters or max 20 ASCII characters.
 */
export function truncateInvalidReason(raw: string): string {
  const trimmed = raw.trim() || "訂單取消";
  // Check if string contains non-ASCII characters (CJK)
  if (/[^\x00-\x7F]/.test(trimmed)) {
    return Array.from(trimmed).slice(0, 6).join("");
  }
  return trimmed.slice(0, 20);
}
