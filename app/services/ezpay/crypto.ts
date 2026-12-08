import crypto from "node:crypto";

const EZPAY_BLOCK_SIZE = 32;

/**
 * Custom PKCS#7 padding on a 32-byte boundary as required by ezPay AES-256-CBC.
 * Note: Standard PKCS#7 uses 16-byte blocks; ezPay explicitly requires 32-byte blocks.
 */
export function pad32(buf: Buffer): Buffer {
  const padLen = EZPAY_BLOCK_SIZE - (buf.length % EZPAY_BLOCK_SIZE);
  return Buffer.concat([buf, Buffer.alloc(padLen, padLen)]);
}

/**
 * Remove custom 32-byte PKCS#7 padding and validate padding bytes.
 */
export function unpad32(buf: Buffer): Buffer {
  if (buf.length === 0 || buf.length % EZPAY_BLOCK_SIZE !== 0) {
    throw new Error("Invalid decrypted buffer length for ezPay 32-byte padding");
  }
  const padLen = buf[buf.length - 1];
  if (padLen < 1 || padLen > EZPAY_BLOCK_SIZE || padLen > buf.length) {
    throw new Error(`Invalid ezPay PKCS#7 padding byte: ${padLen}`);
  }
  for (let i = buf.length - padLen; i < buf.length; i += 1) {
    if (buf[i] !== padLen) {
      throw new Error("Corrupted ezPay PKCS#7 padding bytes");
    }
  }
  return buf.subarray(0, buf.length - padLen);
}

function assertKeyAndIv(hashKey: string, hashIv: string): { key: Buffer; iv: Buffer } {
  const key = Buffer.from(hashKey, "utf8");
  const iv = Buffer.from(hashIv, "utf8");
  if (key.length !== 32) {
    throw new Error(`ezPay HashKey must be 32 bytes (got ${key.length})`);
  }
  if (iv.length !== 16) {
    throw new Error(`ezPay HashIV must be 16 bytes (got ${iv.length})`);
  }
  return { key, iv };
}

/**
 * Encrypt plaintext string or Buffer using ezPay AES-256-CBC + 32-byte PKCS#7 padding.
 * Returns lowercase hexadecimal string.
 */
export function aesEncryptEzPay(
  plaintext: string | Buffer,
  hashKey: string,
  hashIv: string,
): string {
  const { key, iv } = assertKeyAndIv(hashKey, hashIv);
  const plainBuf =
    typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext;
  const cipher = crypto.createCipheriv("aes-256-cbc", key, iv);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(pad32(plainBuf)), cipher.final()]).toString(
    "hex",
  );
}

/**
 * Decrypt lowercase/uppercase hex cipher text using ezPay AES-256-CBC + 32-byte unpadding.
 */
export function aesDecryptEzPay(
  cipherHex: string,
  hashKey: string,
  hashIv: string,
): string {
  const { key, iv } = assertKeyAndIv(hashKey, hashIv);
  const cleanHex = cipherHex.trim();
  if (!/^[0-9a-fA-F]+$/.test(cleanHex) || cleanHex.length % 2 !== 0) {
    throw new Error("Invalid hex ciphertext for ezPay decryption");
  }
  const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(cleanHex, "hex")),
    decipher.final(),
  ]);
  return unpad32(decrypted).toString("utf8");
}

/**
 * RFC 3986 encoding matching PHP `rawurlencode()`.
 */
export function rawUrlEncode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => {
    return `%${ch.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

/**
 * PHP `http_build_query()` compatible serializer (RFC 1738: spaces as `+`).
 * Preserves empty string values (`Key=`) and skips `undefined`/`null`.
 */
export function httpBuildQuery(
  params: Record<string, string | number | undefined | null>,
): string {
  const parts: string[] = [];
  for (const [key, rawVal] of Object.entries(params)) {
    if (rawVal === undefined || rawVal === null) {
      continue;
    }
    const encodedKey = rawUrlEncode(key).replace(/%20/g, "+");
    const encodedVal = rawUrlEncode(String(rawVal)).replace(/%20/g, "+");
    parts.push(`${encodedKey}=${encodedVal}`);
  }
  return parts.join("&");
}

/**
 * Compute ezPay CheckCode for invoice issue / touch / void / query responses.
 * Rule (PDF Attachment 2):
 *   1. Sort fields A->Z: InvoiceTransNo, MerchantID, MerchantOrderNo, RandomNum, TotalAmt
 *   2. Wrap with HashIV=...&...&HashKey=...
 *   3. SHA-256 uppercase hex
 */
export function computeInvoiceCheckCode(
  fields: {
    InvoiceTransNo: string;
    MerchantID: string;
    MerchantOrderNo: string;
    RandomNum: string;
    TotalAmt: string | number;
  },
  hashKey: string,
  hashIv: string,
): string {
  const entries = Object.entries({
    InvoiceTransNo: String(fields.InvoiceTransNo),
    MerchantID: String(fields.MerchantID),
    MerchantOrderNo: String(fields.MerchantOrderNo),
    RandomNum: String(fields.RandomNum),
    TotalAmt: String(fields.TotalAmt),
  }).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const middle = httpBuildQuery(Object.fromEntries(entries));
  const raw = `HashIV=${hashIv}&${middle}&HashKey=${hashKey}`;
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex").toUpperCase();
}

/**
 * Compute CheckValue for EZP_BDV_1.0.0 (`checkBarCode` / `checkLoveCode`) outgoing requests.
 * Rule (PDF BDV Attachment 3):
 *   SHA256("HashKey=" + HashKey + "&" + PostDataHex + "&HashIV=" + HashIV).toUpperCase()
 */
export function computeBdvCheckValue(
  postDataHex: string,
  hashKey: string,
  hashIv: string,
): string {
  const raw = `HashKey=${hashKey}&${postDataHex}&HashIV=${hashIv}`;
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex").toUpperCase();
}

/**
 * Compute CheckCode for EZP_BDV_1.0.0 (`checkBarCode` / `checkLoveCode`) responses.
 * Verified against PDF BDV Attachment 1/4 sample:
 *   SHA256("HashIV=" + HashIV + "&" + ResultHex + "&HashKey=" + HashKey).toUpperCase()
 */
export function computeBdvResponseCheckCode(
  resultHex: string,
  hashKey: string,
  hashIv: string,
): string {
  const raw = `HashIV=${hashIv}&${resultHex}&HashKey=${hashKey}`;
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex").toUpperCase();
}

/**
 * Timing-safe case-insensitive hash comparison.
 */
export function verifyHashEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected.trim().toUpperCase(), "utf8");
  const b = Buffer.from(actual.trim().toUpperCase(), "utf8");
  if (a.length !== b.length || a.length === 0) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}
