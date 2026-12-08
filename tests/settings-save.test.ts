import { describe, expect, it, vi } from "vitest";
import { getAllowedActionOrigins } from "../app/allowed-action-origins";
import { getEzPayErrorDescription } from "../app/services/ezpay/types";
import {
  credentialAvailability,
  settingsCredentialError,
} from "../app/services/settings-form";

vi.mock("~/shopify.server", () => ({
  authenticate: {
    admin: vi.fn(async () => ({
      session: { shop: "ezpay-invoice-dev.myshopify.com" },
    })),
  },
}));

const upsert = vi.fn(async () => ({}));

vi.mock("~/db.server", () => ({
  default: {
    shopSettings: {
      findUnique: vi.fn(async () => ({
        shop: "ezpay-invoice-dev.myshopify.com",
        ezpayEnvironment: "sandbox",
        ezpayMerchantId: "",
        ezpayHashKeyEnc: "",
        ezpayHashIvEnc: "",
      })),
      upsert,
    },
  },
}));

describe("settings form messages", () => {
  it("treats a blank HashKey and HashIV as keep-existing, not an error", () => {
    expect(settingsCredentialError("", "")).toBeNull();
  });

  it("returns a form message for the wrong key length instead of throwing", () => {
    expect(settingsCredentialError("too-short", "")).toMatch(/HashKey/);
    expect(settingsCredentialError("", "short")).toMatch(/HashIV/);
  });

  it("saves toggles when the key fields are left empty", async () => {
    upsert.mockClear();
    const { action } = await import("../app/routes/app.settings");
    const body = new URLSearchParams({
      ezpayEnvironment: "sandbox",
      ezpayMerchantId: "32059798",
      ezpayHashKey: "",
      ezpayHashIv: "",
      autoIssueTrigger: "orders_paid",
      issueMode: "immediate",
      scheduleDays: "7",
      autoVoidOnCancel: "true",
      autoAllowanceOnRefund: "true",
      defaultTaxType: "1",
      defaultTaxRate: "5",
      defaultB2cCarrierMode: "ezpay_member",
      enableBarcodeVerify: "true",
    });
    const response = await action({
      request: new Request("https://app.example/app/settings", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      }),
      params: {},
      context: {},
    });

    expect(response).toMatchObject({
      ok: true,
      message: expect.stringContaining("留空"),
    });
    expect(upsert).toHaveBeenCalledTimes(1);
    const saved = upsert.mock.calls[0][0].update;
    expect(saved.autoVoidOnCancel).toBe(true);
    expect(saved.autoAllowanceOnRefund).toBe(true);
    expect(saved.ezpayHashKeyEnc).toBe("");
    expect(saved.ezpayHashIvEnc).toBe("");
  });

  it("returns the length error from the action without saving", async () => {
    upsert.mockClear();
    const { action } = await import("../app/routes/app.settings");
    const body = new URLSearchParams({
      ezpayEnvironment: "sandbox",
      ezpayMerchantId: "32059798",
      ezpayHashKey: "nope",
      ezpayHashIv: "",
      autoIssueTrigger: "orders_paid",
      issueMode: "immediate",
      scheduleDays: "7",
      autoVoidOnCancel: "true",
      autoAllowanceOnRefund: "true",
      defaultTaxType: "1",
      defaultTaxRate: "5",
      defaultB2cCarrierMode: "ezpay_member",
      enableBarcodeVerify: "true",
    });
    const response = await action({
      request: new Request("https://app.example/app/settings", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body,
      }),
      params: {},
      context: {},
    });

    expect(response).toMatchObject({ ok: false });
    expect(String((response as { message: string }).message)).toMatch(/HashKey/);
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe("env key fallback banner", () => {
  it("stays configured when the merchant id is saved but secrets stay in env", () => {
    const flags = credentialAvailability(
      {
        ezpayMerchantId: "32059798",
        ezpayHashKeyEnc: "",
        ezpayHashIvEnc: "",
      },
      {
        EZPAY_MERCHANT_ID: "32059798",
        EZPAY_HASH_KEY: "k".repeat(32),
        EZPAY_HASH_IV: "i".repeat(16),
      },
    );
    expect(flags.configured).toBe(true);
    expect(flags.hasHashKey).toBe(true);
    expect(flags.hasHashIv).toBe(true);
  });

  it("is not configured when neither the database nor env has keys", () => {
    const flags = credentialAvailability(
      { ezpayMerchantId: "", ezpayHashKeyEnc: "", ezpayHashIvEnc: "" },
      {},
    );
    expect(flags.configured).toBe(false);
  });
});

describe("ezPay error text", () => {
  it("keeps the platform's more specific INV90005 message", () => {
    expect(getEzPayErrorDescription("INV90005", "期間內無Kiosk可用合約")).toContain(
      "期間內無Kiosk可用合約",
    );
  });
});

describe("embedded admin action origins", () => {
  it("allows Shopify admin and the dev tunnel host", () => {
    const origins = getAllowedActionOrigins({
      SHOPIFY_APP_URL: "https://travelling-turn-flexible-need.trycloudflare.com",
    });
    expect(origins).toContain("admin.shopify.com");
    expect(origins).toContain("*.myshopify.com");
    expect(origins).toContain("*.trycloudflare.com");
    expect(origins).toContain("travelling-turn-flexible-need.trycloudflare.com");
  });
});
