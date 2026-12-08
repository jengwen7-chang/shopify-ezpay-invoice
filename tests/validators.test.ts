import { describe, expect, it } from "vitest";
import {
  sanitizeMerchantOrderNo,
  truncateInvalidReason,
  validateCitizenCertFormat,
  validateLoveCodeFormat,
  validateMobileBarcodeFormat,
  validateTaiwanUbn,
} from "../app/services/ezpay/validators";

describe("ezPay Taiwan validators", () => {
  it("validates mobile barcode format", () => {
    expect(validateMobileBarcodeFormat("/abc.123")).toEqual({
      valid: true,
      normalized: "/ABC.123",
    });
    expect(validateMobileBarcodeFormat("/AB+12-3").valid).toBe(true);
    expect(validateMobileBarcodeFormat("ABC12345").valid).toBe(false);
    expect(validateMobileBarcodeFormat("/AB").valid).toBe(false);
  });

  it("validates citizen digital certificate format", () => {
    expect(validateCitizenCertFormat("tp03000001234567")).toEqual({
      valid: true,
      normalized: "TP03000001234567",
    });
    expect(validateCitizenCertFormat("1234567890123456").valid).toBe(false);
  });

  it("validates love code format", () => {
    expect(validateLoveCodeFormat("168001").valid).toBe(true);
    expect(validateLoveCodeFormat("168").valid).toBe(true);
    expect(validateLoveCodeFormat("12").valid).toBe(false);
    expect(validateLoveCodeFormat("12345678").valid).toBe(false);
  });

  it("validates Taiwan UBN checksum including revised mod-5 & 7th-digit-7 rule", () => {
    // Valid UBNs: 54352706 (PDF example), 24536806, 10458575 (7th digit is 7)
    expect(validateTaiwanUbn("54352706").valid).toBe(true);
    expect(validateTaiwanUbn("24536806").valid).toBe(true);
    expect(validateTaiwanUbn("10458575").valid).toBe(true);
    expect(validateTaiwanUbn("12345678").valid).toBe(false);
    expect(validateTaiwanUbn("1234").valid).toBe(false);
  });

  it("sanitizes MerchantOrderNo and truncates InvalidReason", () => {
    expect(sanitizeMerchantOrderNo("SH-5912345678901234567890")).toBe(
      "SH591234567890123456",
    );
    expect(truncateInvalidReason("買受人要求取消這張訂單")).toBe("買受人要求取");
    expect(truncateInvalidReason("Customer requested cancellation")).toBe(
      "Customer requested c",
    );
  });
});
