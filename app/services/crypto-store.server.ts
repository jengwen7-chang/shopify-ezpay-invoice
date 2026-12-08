import crypto from "node:crypto";

const ALGORITHM = "aes-256-gcm";

function resolveMasterKey(): Buffer {
  const configured = process.env.CREDENTIALS_ENCRYPTION_KEY?.trim();
  if (configured) {
    if (!/^[0-9a-fA-F]{64}$/.test(configured)) {
      throw new Error(
        "CREDENTIALS_ENCRYPTION_KEY must be a 64-character hex string (32 bytes)",
      );
    }
    return Buffer.from(configured, "hex");
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "CREDENTIALS_ENCRYPTION_KEY environment variable is required in production",
    );
  }

  // Development / test deterministic key derivation (never use in production)
  const devSeed =
    process.env.SHOPIFY_API_SECRET?.trim() || "dev-local-ezpay-shopify-app";
  return crypto.createHash("sha256").update(devSeed, "utf8").digest();
}

export function encryptSecret(plaintext: string): string {
  if (!plaintext) {
    return "";
  }
  const key = resolveMasterKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("hex")}:${tag.toString("hex")}:${encrypted.toString("hex")}`;
}

export function decryptSecret(payload: string): string {
  if (!payload) {
    return "";
  }
  const parts = payload.split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid encrypted secret format");
  }
  const [ivHex, tagHex, cipherHex] = parts;
  const key = resolveMasterKey();
  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    key,
    Buffer.from(ivHex, "hex"),
  );
  decipher.setAuthTag(Buffer.from(tagHex, "hex"));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(cipherHex, "hex")),
    decipher.final(),
  ]);
  return plain.toString("utf8");
}
