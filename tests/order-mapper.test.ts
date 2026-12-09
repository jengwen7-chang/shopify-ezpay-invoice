import { describe, expect, it } from "vitest";
import {
  OrderInvoiceValidationError,
  addDaysTaiwanYyyyMmDd,
  buildAllowanceInput,
  buildMerchantOrderNo,
  buildReissueMerchantOrderNo,
  lineItemQuantity,
  mapShopifyOrderToEzPayIssue,
  normalizeRestOrderWebhook,
  type ShopInvoiceMappingSettings,
} from "../app/services/order-mapper";

const baseSettings: ShopInvoiceMappingSettings = {
  issueMode: "immediate",
  scheduleDays: 7,
  defaultTaxType: "1",
  defaultTaxRate: 5,
  defaultB2cCarrierMode: "ezpay_member",
};

function assertItemInvariants(
  itemCountStr: string,
  itemPriceStr: string,
  itemAmtStr: string,
  expectedSum: number,
) {
  const counts = itemCountStr.split("|").map(Number);
  const prices = itemPriceStr.split("|").map(Number);
  const amts = itemAmtStr.split("|").map(Number);

  expect(counts.length).toBe(prices.length);
  expect(prices.length).toBe(amts.length);

  let sum = 0;
  for (let i = 0; i < counts.length; i += 1) {
    expect(counts[i]).toBeGreaterThanOrEqual(1);
    expect(prices[i]).toBeGreaterThanOrEqual(0);
    expect(amts[i]).toBe(counts[i] * prices[i]);
    sum += amts[i];
  }
  expect(sum).toBe(expectedSum);
}

describe("order-mapper", () => {
  it("maps B2C order with mobile barcode and shipping + discount while preserving ezPay invariants", () => {
    const order = normalizeRestOrderWebhook({
      id: 5912345678901,
      name: "#1001",
      email: "buyer@example.com",
      current_total_price: "961",
      current_total_discounts: "100",
      customer: { first_name: "大品", last_name: "王", email: "buyer@example.com" },
      shipping_lines: [{ discounted_price: "60" }],
      line_items: [
        {
          title: "經典棉質T恤|限量款",
          quantity: 2,
          price: "500",
          discount_allocations: [{ amount: "99" }],
        },
      ],
      note_attributes: [
        { name: "ezpay_invoice_type", value: "personal" },
        { name: "ezpay_carrier_type", value: "0" },
        { name: "ezpay_carrier_num", value: "/abc.123" },
      ],
    });

    const mapped = mapShopifyOrderToEzPayIssue(
      order,
      baseSettings,
      buildMerchantOrderNo(order.shopifyOrderId),
    );

    expect(mapped.category).toBe("B2C");
    expect(mapped.carrierType).toBe("0");
    expect(mapped.carrierNum).toBe("/ABC.123");
    expect(mapped.loveCode).toBe("");
    expect(mapped.printFlag).toBe("N");
    expect(mapped.amt + mapped.taxAmt).toBe(mapped.totalAmt);
    expect(mapped.totalAmt).toBe(961);
    expect(mapped.itemName).not.toContain("T恤|");
    assertItemInvariants(
      mapped.itemCount,
      mapped.itemPrice,
      mapped.itemAmt,
      mapped.totalAmt,
    );
  });

  it("maps B2B order with valid Taiwan UBN, forces PrintFlag=Y, and reconciles item totals to untaxed Amt", () => {
    const order = normalizeRestOrderWebhook({
      id: 5912345678902,
      name: "#1002",
      email: "corp@example.com",
      current_total_price: "1050",
      line_items: [{ title: "企業軟體授權", quantity: 1, price: "1050" }],
      note_attributes: [
        { name: "ezpay_invoice_type", value: "company" },
        { name: "ezpay_buyer_ubn", value: "54352706" },
        { name: "ezpay_buyer_name", value: "測試科技有限公司" },
        { name: "ezpay_carrier_type", value: "0" },
        { name: "ezpay_carrier_num", value: "/ABC.123" },
      ],
    });

    const mapped = mapShopifyOrderToEzPayIssue(
      order,
      baseSettings,
      buildMerchantOrderNo(order.shopifyOrderId),
    );

    expect(mapped.category).toBe("B2B");
    expect(mapped.buyerUbn).toBe("54352706");
    expect(mapped.buyerName).toBe("測試科技有限公司");
    expect(mapped.printFlag).toBe("Y");
    expect(mapped.carrierType).toBe("");
    expect(mapped.carrierNum).toBe("");
    expect(mapped.amt).toBe(1000);
    expect(mapped.taxAmt).toBe(50);
    expect(mapped.totalAmt).toBe(1050);
    assertItemInvariants(
      mapped.itemCount,
      mapped.itemPrice,
      mapped.itemAmt,
      mapped.amt,
    );
  });

  it("maps donation order and clears carrier fields", () => {
    const order = normalizeRestOrderWebhook({
      id: 5912345678903,
      name: "#1003",
      email: "donor@example.com",
      current_total_price: "500",
      line_items: [{ title: "商品A", quantity: 1, price: "500" }],
      note_attributes: [
        { name: "ezpay_invoice_type", value: "donate" },
        { name: "ezpay_love_code", value: "168001" },
        { name: "ezpay_carrier_type", value: "0" },
      ],
    });

    const mapped = mapShopifyOrderToEzPayIssue(
      order,
      baseSettings,
      buildMerchantOrderNo(order.shopifyOrderId),
    );

    expect(mapped.category).toBe("B2C");
    expect(mapped.loveCode).toBe("168001");
    expect(mapped.carrierType).toBe("");
    expect(mapped.printFlag).toBe("N");
  });

  it("keeps one MerchantOrderNo per order and uses R-generation only for an explicit reissue", () => {
    expect(buildMerchantOrderNo(5912345678904)).toBe("SH5912345678904");
    expect(buildMerchantOrderNo("gid://shopify/Order/5912345678904")).toBe(
      "SH5912345678904",
    );
    expect(buildReissueMerchantOrderNo(5912345678904, 1)).toBe(
      "SH5912345678904",
    );
    expect(buildReissueMerchantOrderNo(5912345678904, 2)).toBe(
      "SH5912345678904R2",
    );
    expect(buildReissueMerchantOrderNo(5912345678904, 2)).not.toContain("_");
  });

  it("supports wait_trigger and scheduled modes", () => {
    const order = normalizeRestOrderWebhook({
      id: 5912345678904,
      name: "#1004",
      email: "wait@example.com",
      current_total_price: "300",
      line_items: [{ title: "商品B", quantity: 1, price: "300" }],
    });

    const waitMapped = mapShopifyOrderToEzPayIssue(
      order,
      { ...baseSettings, issueMode: "wait_trigger" },
      "SH5912345678904",
    );
    expect(waitMapped.status).toBe("0");
    expect(waitMapped.carrierType).toBe("2");
    expect(waitMapped.kioskPrintFlag).toBe("");

    const scheduledMapped = mapShopifyOrderToEzPayIssue(
      order,
      { ...baseSettings, issueMode: "scheduled", scheduleDays: 7 },
      "SH5912345678904_2",
    );
    expect(scheduledMapped.status).toBe("3");
    expect(scheduledMapped.createStatusTime).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("builds B2C and B2B allowance inputs accurately", () => {
    const b2c = buildAllowanceInput({
      invoiceNumber: "AB12345678",
      merchantOrderNo: "SH1001",
      category: "B2C",
      refundAmount: 500,
    });
    expect(b2c.itemTaxAmt).toBe("0");
    expect(b2c.totalAmt).toBe(500);

    const b2b = buildAllowanceInput({
      invoiceNumber: "AB12345679",
      merchantOrderNo: "SH1002",
      category: "B2B",
      refundAmount: 1050,
    });
    expect(Number(b2b.itemAmt) + Number(b2b.itemTaxAmt)).toBe(1050);

    // Zero-tax / tax-free B2B allowance must not divide by 1.05
    const b2bZeroTax = buildAllowanceInput({
      invoiceNumber: "AB12345680",
      merchantOrderNo: "SH1003",
      category: "B2B",
      taxType: "2",
      taxRate: 0,
      refundAmount: 1000,
    });
    expect(b2bZeroTax.itemAmt).toBe("1000");
    expect(b2bZeroTax.itemTaxAmt).toBe("0");
  });

  it("throws OrderInvoiceValidationError instead of silently downgrading invalid company UBN or invalid carrier", () => {
    const invalidUbnOrder = normalizeRestOrderWebhook({
      id: 5912345678910,
      name: "#1010",
      email: "corp@example.com",
      current_total_price: "500",
      line_items: [{ title: "商品A", quantity: 1, price: "500" }],
      note_attributes: [
        { name: "ezpay_invoice_type", value: "company" },
        { name: "ezpay_buyer_ubn", value: "12345678" },
        { name: "ezpay_buyer_name", value: "錯誤統編公司" },
      ],
    });

    expect(() =>
      mapShopifyOrderToEzPayIssue(invalidUbnOrder, baseSettings, "SH1010"),
    ).toThrowError(OrderInvoiceValidationError);

    const invalidBarcodeOrder = normalizeRestOrderWebhook({
      id: 5912345678911,
      name: "#1011",
      email: "user@example.com",
      current_total_price: "500",
      line_items: [{ title: "商品A", quantity: 1, price: "500" }],
      note_attributes: [
        { name: "ezpay_invoice_type", value: "personal" },
        { name: "ezpay_carrier_type", value: "0" },
        { name: "ezpay_carrier_num", value: "BADCODE" },
      ],
    });

    expect(() =>
      mapShopifyOrderToEzPayIssue(invalidBarcodeOrder, baseSettings, "SH1011"),
    ).toThrowError(OrderInvoiceValidationError);
  });

  it("calculates CreateStatusTime in Taiwan timezone (UTC+8) for early-morning Taiwan orders", () => {
    // 2026-12-08 01:30:00 Asia/Taipei == 2026-12-07T17:30:00.000Z UTC
    const earlyMorningTaipei = new Date("2026-12-07T17:30:00.000Z");
    expect(addDaysTaiwanYyyyMmDd(earlyMorningTaipei, 7)).toBe("2026-12-15");
  });

  it("drops line items Shopify has already removed (current_quantity 0) instead of invoicing them as quantity 1", () => {
    expect(lineItemQuantity(0, 2)).toBe(0);
    expect(lineItemQuantity(undefined, 2)).toBe(2);

    const order = normalizeRestOrderWebhook({
      id: 5912345678920,
      name: "#1020",
      email: "buyer@example.com",
      current_total_price: "300",
      line_items: [
        {
          title: "已刪除商品",
          quantity: 1,
          current_quantity: 0,
          price: "500",
        },
        {
          title: "保留商品",
          quantity: 1,
          current_quantity: 1,
          price: "300",
        },
      ],
    });

    expect(order.lineItems).toEqual([
      expect.objectContaining({ title: "保留商品", quantity: 1, unitPrice: 300 }),
    ]);

    const mapped = mapShopifyOrderToEzPayIssue(order, baseSettings, "SH1020");
    expect(mapped.itemName).toBe("保留商品");
    expect(mapped.itemCount).toBe("1");
    expect(mapped.itemPrice).toBe("300");
    expect(mapped.itemAmt).toBe("300");
    expect(mapped.totalAmt).toBe(300);
  });

  it("falls back to paper invoice without fabricating fake email when order has no email", () => {
    const phoneOnlyOrder = normalizeRestOrderWebhook({
      id: 5912345678912,
      name: "#1012",
      email: "",
      current_total_price: "500",
      line_items: [{ title: "商品A", quantity: 1, price: "500" }],
      note_attributes: [
        { name: "ezpay_invoice_type", value: "personal" },
        { name: "ezpay_carrier_type", value: "2" },
      ],
    });

    const mapped = mapShopifyOrderToEzPayIssue(
      phoneOnlyOrder,
      baseSettings,
      "SH1012",
    );
    expect(mapped.buyerEmail).toBe("");
    expect(mapped.carrierType).toBe("");
    expect(mapped.printFlag).toBe("Y");
  });
});
