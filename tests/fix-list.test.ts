import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { truncateInvalidReason } from "../app/services/ezpay/validators";
import {
  allowanceStatusAfterRemain,
  automationWarning,
  buyerFacingInvoice,
  filingPeriodEndYyyyMmDd,
  isPendingConfirmationAutoResendStopped,
  isWaitingTriggerStale,
  issueBlockForOrder,
  reconcilePaidOrders,
  redactInvoiceFields,
  refundItemTitle,
  reissueBlockReason,
  nextVoidRetryAt,
  planVoidFailure,
  remainAfterAllowanceTouch,
  resolveRefundAmount,
  scheduledSearchOutcome,
  scheduleCrossesFilingPeriod,
  trustedClientIp,
  VOID_RETRY_DELAY_MS,
} from "../app/services/invoice-policy";
import { getClientIp } from "../app/services/rate-limit.server";
import {
  OrderInvoiceValidationError,
  buildAllowanceInput,
  cleanText,
  mapShopifyOrderToEzPayIssue,
  normalizeRestOrderWebhook,
  orderPricedAs,
  type ShopInvoiceMappingSettings,
} from "../app/services/order-mapper";
import { assertTaxSettings } from "../app/services/settings-rules";
import { getEzPayErrorDescription } from "../app/services/ezpay/types";
import { splitTax } from "../app/services/tax-split";
import {
  fetchShopifyOrderById,
  INVOICE_METAFIELD_DEFINITIONS,
} from "../app/services/shopify-order.server";

const settings: ShopInvoiceMappingSettings = {
  issueMode: "immediate",
  scheduleDays: 7,
  defaultTaxType: "1",
  defaultTaxRate: 5,
  defaultB2cCarrierMode: "ezpay_member",
};

function order(patch: Record<string, unknown> = {}) {
  return normalizeRestOrderWebhook({
    id: 5912345678999,
    name: "#1999",
    email: "buyer@example.com",
    current_total_price: "1050",
    currency: "TWD",
    financial_status: "paid",
    line_items: [{ title: "商品", quantity: 1, price: "1050" }],
    ...patch,
  });
}

describe("F1 customs clearance", () => {
  it("sends customsClearance 1 for zero-rated invoices", () => {
    const mapped = mapShopifyOrderToEzPayIssue(
      order(),
      { ...settings, defaultTaxType: "2", defaultCustomsClearance: "1" },
      "SH1999",
    );
    expect(mapped.customsClearance).toBe("1");
    expect(mapped.taxType).toBe("2");
    expect(mapped.taxRate).toBe(0);
  });

  it("throws and does not build a payload when zero-rate has no customs flag", () => {
    expect(() =>
      mapShopifyOrderToEzPayIssue(
        order(),
        { ...settings, defaultTaxType: "2", defaultCustomsClearance: "" },
        "SH1999",
      ),
    ).toThrowError(OrderInvoiceValidationError);
  });

  it("leaves customs clearance empty for taxable and exempt invoices", () => {
    expect(
      mapShopifyOrderToEzPayIssue(order(), settings, "SH1999").customsClearance,
    ).toBe("");
    expect(
      mapShopifyOrderToEzPayIssue(
        order(),
        { ...settings, defaultTaxType: "3" },
        "SH1999",
      ).customsClearance,
    ).toBe("");
  });
});

describe("F2 allowance remain is local", () => {
  it("ignores a zero RemainAmt and uses the local balance", () => {
    const remain = remainAfterAllowanceTouch("C", 1000, 300);
    expect(remain).toBe(700);
    expect(allowanceStatusAfterRemain(remain)).toBe("ALLOWANCE_PARTIAL");
    expect(allowanceStatusAfterRemain(remainAfterAllowanceTouch("C", 300, 300))).toBe(
      "ALLOWANCE_FULL",
    );
    expect(remainAfterAllowanceTouch("D", 1000, 300)).toBe(1000);
  });
});

describe("F6 tax split strategies", () => {
  const amounts = [10, 31, 52, 115, 1000, 1050];

  it("keeps Amt + TaxAmt = TotalAmt for both strategies", () => {
    const rows = amounts.map((total) => ({
      total,
      A: splitTax(total, 5, "A"),
      B: splitTax(total, 5, "B"),
    }));
    expect(rows).toEqual([
      { total: 10, A: { amt: 10, tax: 0 }, B: { amt: 9, tax: 1 } },
      { total: 31, A: { amt: 30, tax: 1 }, B: { amt: 29, tax: 2 } },
      { total: 52, A: { amt: 50, tax: 2 }, B: { amt: 49, tax: 3 } },
      { total: 115, A: { amt: 110, tax: 5 }, B: { amt: 109, tax: 6 } },
      { total: 1000, A: { amt: 952, tax: 48 }, B: { amt: 952, tax: 48 } },
      { total: 1050, A: { amt: 1000, tax: 50 }, B: { amt: 1000, tax: 50 } },
    ]);
    for (const row of rows) {
      expect(row.A.amt + row.A.tax).toBe(row.total);
      expect(row.B.amt + row.B.tax).toBe(row.total);
    }
  });

  it("uses strategy A for a real B2C payload", () => {
    const mapped = mapShopifyOrderToEzPayIssue(
      order({ current_total_price: "115", line_items: [{ title: "商品", quantity: 1, price: "115" }] }),
      settings,
      "SH115",
    );
    expect(mapped.amt).toBe(110);
    expect(mapped.taxAmt).toBe(5);
    expect(mapped.amt + mapped.taxAmt).toBe(mapped.totalAmt);
  });
});

describe("F8 automation banner", () => {
  it("warns when void or allowance automation is off", () => {
    expect(
      automationWarning({ autoVoidOnCancel: false, autoAllowanceOnRefund: true }),
    ).toMatch(/不會自動作廢/);
    expect(
      automationWarning({ autoVoidOnCancel: true, autoAllowanceOnRefund: false }),
    ).toMatch(/不會自動開立折讓/);
    expect(
      automationWarning({ autoVoidOnCancel: true, autoAllowanceOnRefund: true }),
    ).toBeNull();
  });
});

describe("F11 reconcile", () => {
  it("lists a missing invoice, a stale failure, and an amount mismatch", () => {
    const now = new Date("2026-12-09T00:00:00.000Z");
    const findings = reconcilePaidOrders(
      [
        { id: "1", name: "#1", currentTotalPrice: 300, financialStatus: "paid" },
        { id: "2", name: "#2", currentTotalPrice: 300, financialStatus: "paid" },
        { id: "3", name: "#3", currentTotalPrice: 500, financialStatus: "paid" },
      ],
      [
        {
          shopifyOrderId: "2",
          status: "FAILED",
          totalAmt: 300,
          createdAt: new Date(now.getTime() - 25 * 60 * 60 * 1000),
        },
        {
          shopifyOrderId: "3",
          status: "ISSUED",
          totalAmt: 300,
          createdAt: now,
          invoiceNumber: "AB1",
        },
      ],
      now,
    );
    expect(findings.map((row) => row.kind).sort()).toEqual([
      "amount_mismatch",
      "missing",
      "stale",
    ]);
  });
});

describe("F12 filing period and stale confirmation", () => {
  it("flags 28 Dec plus 7 days as crossing the filing period", () => {
    const now = new Date("2026-12-28T04:00:00.000Z");
    expect(filingPeriodEndYyyyMmDd("2026-12-28")).toBe("2026-12-31");
    expect(scheduleCrossesFilingPeriod(now, 7)).toBe(true);
  });

  it("stops automatic resend after 24 hours and flags a 7-day wait", () => {
    const now = new Date("2026-12-09T12:00:00.000Z");
    expect(
      isPendingConfirmationAutoResendStopped(
        new Date(now.getTime() - 25 * 60 * 60 * 1000),
        now,
      ),
    ).toBe(true);
    expect(
      isPendingConfirmationAutoResendStopped(
        new Date(now.getTime() - 23 * 60 * 60 * 1000),
        now,
      ),
    ).toBe(false);
    expect(
      isWaitingTriggerStale(new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000), now),
    ).toBe(true);
  });
});

describe("F13 tax settings and mixed tax", () => {
  it("rejects tax rates other than 5 and tax type 9", () => {
    expect(() => assertTaxSettings("1", 0.05)).toThrow(/稅率/);
    expect(() => assertTaxSettings("1", -1)).toThrow(/稅率/);
    expect(() => assertTaxSettings("9", 5)).toThrow(/課稅別/);
    expect(() =>
      mapShopifyOrderToEzPayIssue(
        order(),
        { ...settings, defaultTaxType: "9" },
        "SH9",
      ),
    ).toThrowError(/不會改當成應稅|不能使用/);
  });

  it("builds a B2C mixed taxable plus exempt invoice", () => {
    const mapped = mapShopifyOrderToEzPayIssue(
      order({
        current_total_price: "150",
        line_items: [
          {
            title: "應稅商品",
            quantity: 1,
            price: "100",
            properties: [{ name: "ezpay_item_tax_type", value: "1" }],
          },
          {
            title: "免稅商品",
            quantity: 1,
            price: "50",
            properties: [{ name: "ezpay_item_tax_type", value: "3" }],
          },
        ],
      }),
      { ...settings, mixedTaxEnabled: true },
      "SH150",
    );
    expect(mapped.taxType).toBe("9");
    expect(mapped.taxRate).toBe(5);
    expect(mapped.amtSales).toBe(95);
    expect(mapped.amtFree).toBe(50);
    expect(mapped.amtZero).toBe(0);
    expect(mapped.amt).toBe((mapped.amtSales ?? 0) + (mapped.amtZero ?? 0) + (mapped.amtFree ?? 0));
    expect(mapped.amt + mapped.taxAmt).toBe(mapped.totalAmt);
    expect(mapped.totalAmt).toBe(150);
    expect(mapped.itemTaxType).toBe("1|3");
  });
});

describe("F14 refund amount", () => {
  it("asks for a retry when the refund transaction is still pending", () => {
    expect(
      resolveRefundAmount({
        transactions: [{ kind: "refund", status: "pending", amount: "100" }],
      }).action,
    ).toBe("retry");
  });

  it("does not add tax on top of a tax-included line, and includes shipping", () => {
    const decision = resolveRefundAmount({
      refund_line_items: [{ subtotal: 80, total_tax: 4 }],
      shipping: { amount: 20, tax: 1 },
      taxes_included: true,
    });
    expect(decision).toEqual({ action: "amount", amount: 100 });
  });

  it("uses the returned item name", () => {
    expect(
      refundItemTitle({
        refund_line_items: [{ line_item: { title: "藍色上衣" } }],
      }),
    ).toBe("藍色上衣");
  });
});

describe("F15 field cleaning", () => {
  it("strips control characters from the name and address", () => {
    const mapped = mapShopifyOrderToEzPayIssue(
      order({
        email: "buyer@example.com",
        billing_address: { address1: "台北市\n中山路", last_name: "王\t小明" },
        customer: { first_name: "", last_name: "" },
      }),
      settings,
      "SHCLEAN",
    );
    expect(mapped.buyerAddress).not.toMatch(/[\u0000-\u001F]/);
    expect(mapped.buyerName).not.toMatch(/[\u0000-\u001F]/);
    expect(cleanText("a\nb\tc")).toBe("a b c");
  });

  it("does not put a 60-character email on a carrier and prints instead", () => {
    const email = `${"a".repeat(48)}@example.com`;
    expect(email.length).toBeGreaterThan(50);
    const mapped = mapShopifyOrderToEzPayIssue(
      order({ email, current_total_price: "300", line_items: [{ title: "商品", quantity: 1, price: "300" }] }),
      settings,
      "SHEMAIL",
    );
    expect(mapped.buyerEmail).toBe("");
    expect(mapped.carrierType).toBe("");
    expect(mapped.printFlag).toBe("Y");
  });
});

describe("F16 currency, gift cards, and tips", () => {
  it("blocks a non-TWD order before any invoice is built", () => {
    const block = issueBlockForOrder(order({ currency: "USD" }), {
      giftCardInvoiceMode: "include",
    });
    expect(block?.code).toBe("CURRENCY_NOT_TWD");
  });

  it("keeps gift cards in the invoice unless the manual setting is on", () => {
    const giftOrder = order({
      line_items: [{ title: "禮品卡", quantity: 1, price: "500", gift_card: true }],
      current_total_price: "500",
    });
    expect(issueBlockForOrder(giftOrder, { giftCardInvoiceMode: "include" })).toBeNull();
    expect(issueBlockForOrder(giftOrder, { giftCardInvoiceMode: "manual" })?.code).toBe(
      "GIFT_CARD_MANUAL",
    );
  });

  it("subtracts tips only when that setting is selected", () => {
    const tipped = order({
      current_total_price: "120",
      total_tip_received: "20",
      line_items: [{ title: "商品", quantity: 1, price: "100" }],
    });
    expect(mapShopifyOrderToEzPayIssue(tipped, settings, "SHTIP").totalAmt).toBe(120);
    expect(
      mapShopifyOrderToEzPayIssue(
        tipped,
        { ...settings, tipHandling: "exclude" },
        "SHTIP",
      ).totalAmt,
    ).toBe(100);
  });
});

describe("F17 reissue guards", () => {
  it("blocks reissue when an allowance exists and keeps the original amount", () => {
    expect(
      reissueBlockReason(
        { status: "VOIDED", loveCode: "", totalAmt: 300 },
        [{ status: "CONFIRMED" }],
      ),
    ).toMatch(/折讓/);
    const priced = orderPricedAs(order({ current_total_price: "999" }), 300);
    const mapped = mapShopifyOrderToEzPayIssue(priced, settings, "SHR2");
    expect(mapped.totalAmt).toBe(300);
  });
});

describe("F18 buyer-facing invoice", () => {
  it("shows the number and random code, and says voided after a void", () => {
    expect(
      buyerFacingInvoice({ status: "ISSUED", invoiceNumber: "AB1", randomNum: "0142" }).label,
    ).toContain("AB1");
    expect(
      buyerFacingInvoice({ status: "VOIDED", invoiceNumber: "AB1", randomNum: "0142" }).voided,
    ).toBe(true);
    const liquid = readFileSync(
      "extensions/cart-invoice-fields/blocks/order-invoice.liquid",
      "utf8",
    );
    expect(liquid).toContain("invoice_number");
    expect(liquid).toContain("已作廢");
    expect(INVOICE_METAFIELD_DEFINITIONS.map((row) => row.key)).toContain("invoice_number");
  });

  it("follows the line-item cursor when an order has another page", async () => {
    const page = (title: string, hasNextPage: boolean, endCursor: string | null) => ({
      pageInfo: { hasNextPage, endCursor },
      nodes: [
        {
          title,
          currentQuantity: 1,
          quantity: 1,
          originalUnitPriceSet: { shopMoney: { amount: "10" } },
          totalDiscountSet: { shopMoney: { amount: "0" } },
        },
      ],
    });
    const pages = [page("第一頁", true, "cursor-2"), page("第二頁", false, null)];
    let calls = 0;
    const loaded = await fetchShopifyOrderById(
      {
        graphql: async () =>
          ({
            json: async () => ({
              data: {
                order: {
                  id: "gid://shopify/Order/42",
                  name: "#42",
                  currencyCode: "TWD",
                  displayFinancialStatus: "PAID",
                  currentTotalPriceSet: { shopMoney: { amount: "20" } },
                  lineItems: pages[calls++],
                },
              },
            }),
          }) as Response,
      },
      "42",
    );
    expect(loaded?.lineItems.map((item) => item.title)).toEqual(["第一頁", "第二頁"]);
    expect(calls).toBe(2);
  });
});

describe("F19 redact", () => {
  const record = {
    buyerEmail: "Buyer@Example.com",
    buyerName: "王小明",
    buyerAddress: "台北市中山路",
    category: "B2C",
    status: "ISSUED",
    carrierType: "2",
    carrierNum: "Buyer@Example.com",
    rawRequestJson: '{"buyerEmail":"Buyer@Example.com","buyerName":"王小明"}',
    rawResponseJson: "台北市中山路",
  };

  it("removes the email, name, and address in the anonymize mode", () => {
    const next = redactInvoiceFields(record, "buyer@example.com", "anonymize_keep_invoice");
    const packed = JSON.stringify(next);
    expect(packed).not.toContain("Buyer@Example.com");
    expect(packed).not.toContain("王小明");
    expect(packed).not.toContain("台北市中山路");
    expect(next?.rawRequestJson).toBeNull();
  });

  it("keeps the current mode from clearing an issued buyer name", () => {
    const next = redactInvoiceFields(record, "buyer@example.com", "current");
    expect(next?.buyerName).toBe("王小明");
    expect(next?.buyerEmail).toBe("");
  });
});

describe("live void and scheduled search", () => {
  it("maps LIB10005 and LIB10014 to the messages seen on the test site", () => {
    expect(getEzPayErrorDescription("LIB10005")).toContain("請勿重覆作廢");
    expect(getEzPayErrorDescription("LIB10014")).toContain("24 小時");
    expect(getEzPayErrorDescription("IMG20004")).toContain("必要資料不齊全");
  });

  it("treats LIB10005 as already voided", () => {
    const plan = planVoidFailure({
      code: "LIB10005",
      detail: "該發票已作廢過，請勿重覆作廢",
      remainAmt: 300,
      voidRetryCount: 0,
      lastErrorCode: null,
    });
    expect(plan.kind).toBe("already_voided");
    expect(plan.status).toBe("VOIDED");
    expect(plan.lastErrorCode).toBeNull();
  });

  it("keeps LIB10009 when LIB10014 arrives and waits 25 hours without using a retry", () => {
    const now = new Date("2026-12-09T01:00:00.000Z");
    const plan = planVoidFailure({
      code: "LIB10014",
      detail: "該發票號碼24小時內請勿重複發送",
      remainAmt: 300,
      voidRetryCount: 1,
      lastErrorCode: "LIB10009",
      now,
    });
    expect(plan.voidRetryCount).toBe(1);
    expect(plan.lastErrorCode).toBe("LIB10009");
    expect(plan.warningCode).toBe("LIB10014");
    expect(plan.status).toBe("ISSUED");
    expect(plan.voidRetryAfter?.getTime()).toBe(now.getTime() + VOID_RETRY_DELAY_MS);
    expect(plan.lastErrorMessage).toContain("24 小時內不能再送作廢");
    expect(nextVoidRetryAt(now).getTime() - now.getTime()).toBe(25 * 60 * 60 * 1000);
  });

  it("does not alert on IMG20004 before the scheduled date, and does after", () => {
    const now = new Date("2026-12-09T04:00:00.000Z");
    expect(
      scheduledSearchOutcome({
        status: "SCHEDULED",
        createStatusTime: "2026-12-20",
        searchStatus: "IMG20004",
        now,
      }),
    ).toBe("still_scheduled");
    expect(
      scheduledSearchOutcome({
        status: "SCHEDULED",
        createStatusTime: "2026-12-08",
        searchStatus: "IMG20004",
        now,
      }),
    ).toBe("overdue");
    const future = reconcilePaidOrders(
      [{ id: "9", name: "#9", currentTotalPrice: 300, financialStatus: "paid" }],
      [
        {
          shopifyOrderId: "9",
          status: "SCHEDULED",
          totalAmt: 300,
          createdAt: now,
          createStatusTime: "2026-12-20",
          lastErrorCode: "IMG20004",
        },
      ],
      now,
    );
    expect(future).toEqual([]);
    const past = reconcilePaidOrders(
      [{ id: "9", name: "#9", currentTotalPrice: 300, financialStatus: "paid" }],
      [
        {
          shopifyOrderId: "9",
          status: "SCHEDULED",
          totalAmt: 300,
          createdAt: now,
          createStatusTime: "2026-12-01",
          lastErrorCode: "IMG20004",
        },
      ],
      now,
    );
    expect(past.map((row) => row.kind)).toEqual(["stale"]);
  });
});

describe("F20 small rules", () => {
  it("limits a Chinese void reason to 6 characters", () => {
    expect(truncateInvalidReason("買受人要求取消這張訂單")).toBe("買受人要求取");
  });

  it("does not trust x-forwarded-for when a platform IP is present", () => {
    const headers = new Headers({
      "x-forwarded-for": "1.1.1.1",
      "cf-connecting-ip": "2.2.2.2",
    });
    const request = new Request("https://app.example", { headers });
    expect(getClientIp(request)).toBe("2.2.2.2");
    expect(trustedClientIp(request)).toBe("2.2.2.2");
    expect(
      getClientIp(new Request("https://app.example", { headers: { "x-forwarded-for": "9.9.9.9" } })),
    ).toBe("unknown");
  });

  it("keeps allowance item names and B2B tax on strategy A", () => {
    const allowance = buildAllowanceInput({
      invoiceNumber: "AB12345678",
      merchantOrderNo: "SH1",
      category: "B2B",
      refundAmount: 1050,
      itemName: "藍色上衣",
    });
    expect(allowance.itemName).toContain("藍色上衣");
    expect(Number(allowance.itemAmt) + Number(allowance.itemTaxAmt)).toBe(1050);
  });
});
