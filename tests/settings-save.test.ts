import { describe, expect, it, vi } from "vitest";
import { getAllowedActionOrigins } from "../app/allowed-action-origins";
import { getEzPayErrorDescription } from "../app/services/ezpay/types";
import {
  credentialAvailability,
  selectCredentialSource,
  settingsCredentialError,
} from "../app/services/settings-form";

vi.mock("~/shopify.server", () => ({
  authenticate: {
    admin: vi.fn(async () => ({
      session: { shop: "example.myshopify.com" },
    })),
  },
}));

const upsert = vi.fn(async () => ({}));

vi.mock("~/db.server", () => ({
  default: {
    shopSettings: {
      findUnique: vi.fn(async () => ({
        shop: "example.myshopify.com",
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
      ezpayMerchantId: "3622183",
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
    } as never);

    expect(response).toMatchObject({
      ok: true,
      message: expect.stringContaining("留空"),
    });
    expect(upsert).toHaveBeenCalledTimes(1);
    const saved = (
      upsert.mock.calls as unknown as Array<[{ update: Record<string, unknown> }]>
    )[0][0].update;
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
      ezpayMerchantId: "3622183",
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
    } as never);

    expect(response).toMatchObject({ ok: false });
    expect(String((response as { message: string }).message)).toMatch(/HashKey/);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("rejects a tax rate other than 5 and does not save", async () => {
    upsert.mockClear();
    const { action } = await import("../app/routes/app.settings");
    const body = new URLSearchParams({
      ezpayEnvironment: "sandbox",
      ezpayMerchantId: "3622183",
      ezpayHashKey: "",
      ezpayHashIv: "",
      autoIssueTrigger: "orders_paid",
      issueMode: "immediate",
      scheduleDays: "7",
      autoVoidOnCancel: "true",
      autoAllowanceOnRefund: "false",
      defaultTaxType: "1",
      defaultTaxRate: "0.05",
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
    } as never);
    expect(response).toMatchObject({ ok: false });
    expect(String((response as { message: string }).message)).toMatch(/稅率/);
    expect(upsert).not.toHaveBeenCalled();
  });
});

describe("per-shop ezPay credentials", () => {
  const envKeys = {
    EZPAY_MERCHANT_ID: "3622183",
    EZPAY_HASH_KEY: "k".repeat(32),
    EZPAY_HASH_IV: "i".repeat(16),
  };
  const savedIdOnly = {
    ezpayMerchantId: "3622183",
    ezpayHashKeyEnc: "",
    ezpayHashIvEnc: "",
  };

  it("ignores env keys unless single-store mode is on", () => {
    const flags = credentialAvailability(savedIdOnly, envKeys);
    expect(flags.configured).toBe(false);
    expect(flags.source).toBeNull();
    expect(selectCredentialSource(savedIdOnly, envKeys)).toBeNull();
    expect(
      selectCredentialSource(savedIdOnly, {
        ...envKeys,
        EZPAY_SINGLE_STORE_MODE: "false",
      }),
    ).toBeNull();
  });

  it("uses env keys only when EZPAY_SINGLE_STORE_MODE=true", () => {
    const env = { ...envKeys, EZPAY_SINGLE_STORE_MODE: "true" };
    const flags = credentialAvailability(savedIdOnly, env);
    expect(flags.configured).toBe(true);
    expect(flags.hasHashKey).toBe(false);
    expect(flags.hasHashIv).toBe(false);
    expect(flags.source).toBe("single-store-env");
    expect(selectCredentialSource(savedIdOnly, env)).toBe("single-store-env");
  });

  it("prefers a complete database record over single-store env keys", () => {
    const record = {
      ezpayMerchantId: "3622183",
      ezpayHashKeyEnc: "enc-key",
      ezpayHashIvEnc: "enc-iv",
    };
    expect(
      selectCredentialSource(record, {
        ...envKeys,
        EZPAY_SINGLE_STORE_MODE: "true",
      }),
    ).toBe("database");
    expect(credentialAvailability(record, {}).configured).toBe(true);
  });

  it("is not configured when neither the database nor env has keys", () => {
    const flags = credentialAvailability(
      { ezpayMerchantId: "", ezpayHashKeyEnc: "", ezpayHashIvEnc: "" },
      { EZPAY_SINGLE_STORE_MODE: "true" },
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
      SHOPIFY_APP_URL: "https://dev-tunnel.example.com",
    });
    expect(origins).toContain("admin.shopify.com");
    expect(origins).toContain("*.myshopify.com");
    expect(origins).toContain("*.trycloudflare.com");
    expect(origins).toContain("dev-tunnel.example.com");
  });
});
