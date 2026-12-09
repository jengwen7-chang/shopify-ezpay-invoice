import type {
  IssueAllowanceInput,
  IssueInvoiceInput,
} from "./ezpay/types";
import {
  sanitizeMerchantOrderNo,
  validateCitizenCertFormat,
  validateLoveCodeFormat,
  validateMobileBarcodeFormat,
  validateTaiwanUbn,
} from "./ezpay/validators";
import { splitTax, type TaxSplitStrategy } from "./tax-split";

export const EZPAY_ATTR_KEYS = {
  invoiceType: "ezpay_invoice_type", // "personal" | "company" | "donate"
  carrierType: "ezpay_carrier_type", // "2" (ezPay member) | "0" (mobile) | "1" (citizen) | ""
  carrierNum: "ezpay_carrier_num",
  loveCode: "ezpay_love_code",
  buyerUbn: "ezpay_buyer_ubn",
  buyerName: "ezpay_buyer_name",
  printFlag: "ezpay_print_flag", // "Y" | "N"
} as const;

export type InvoicePreferenceType = "personal" | "company" | "donate";

export interface ParsedInvoiceAttributes {
  invoiceType: InvoicePreferenceType;
  carrierType: "" | "0" | "1" | "2";
  carrierNum: string;
  loveCode: string;
  buyerUbn: string;
  buyerName: string;
  printFlag?: "Y" | "N";
}

export interface NormalizedOrderLineItem {
  title: string;
  variantTitle?: string;
  quantity: number;
  /** Tax-inclusive unit price (in shop currency, TWD integer or decimal) */
  unitPrice: number;
  /** Total discount allocated to this line item (positive number) */
  totalDiscount: number;
  giftCard?: boolean;
  /** 1 taxable, 2 zero-rated, 3 exempt. Used only when mixed tax is enabled. */
  itemTaxType?: "1" | "2" | "3";
}

export interface NormalizedShopifyOrder {
  shopifyOrderId: string;
  orderName: string;
  email: string;
  customerName: string;
  billingAddress: string;
  totalPrice: number;
  totalShippingPrice: number;
  totalDiscounts: number;
  lineItems: NormalizedOrderLineItem[];
  attributes: Array<{ key?: string; name?: string; value?: string | null }>;
  createdAt?: string;
  /** Shop currency. Missing means TWD so older payloads keep working. */
  currency?: string;
  cancelledAt?: string | null;
  financialStatus?: string | null;
  fulfillmentStatus?: string | null;
  totalTip?: number;
  taxesIncluded?: boolean;
}

export interface ShopInvoiceMappingSettings {
  issueMode: string; // "immediate" | "wait_trigger" | "scheduled"
  scheduleDays: number;
  defaultTaxType: string; // "1" | "2" | "3"
  defaultTaxRate: number;
  defaultB2cCarrierMode: string; // "ezpay_member" | "print"
  defaultCustomsClearance?: string;
  mixedTaxEnabled?: boolean;
  tipHandling?: string; // "include_in_total" | "exclude"
  verifyBarcodeBeforeIssue?: boolean;
}

export interface EzPayLineItemEntry {
  name: string;
  count: number;
  unit: string;
  price: number;
  amt: number;
  itemTaxType?: "1" | "2" | "3";
}

export class OrderInvoiceValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "OrderInvoiceValidationError";
    this.code = code;
  }
}

/**
 * Quantity still on the order. Shopify sends `current_quantity` / `currentQuantity` = 0
 * after a line is removed; that must not be coerced back to 1.
 */
export function lineItemQuantity(current: unknown, fallback: unknown): number {
  const source = current ?? fallback ?? 1;
  const quantity = Math.round(Number(source));
  if (!Number.isFinite(quantity) || quantity < 1) {
    return 0;
  }
  return quantity;
}

/**
 * Extract numeric Shopify order ID from either a REST numeric ID or a GraphQL GID (`gid://shopify/Order/12345`).
 */
export function extractNumericShopifyId(idOrGid: string | number): string {
  const str = String(idOrGid).trim();
  const match = str.match(/(\d+)$/);
  return match ? match[1] : str.replace(/[^A-Za-z0-9_]/g, "");
}

/**
 * The one ezPay MerchantOrderNo for a Shopify order (<= 20 chars, `[A-Za-z0-9_]`).
 * Retries reuse this value. Do not append `_2` / `_3`.
 */
export function buildMerchantOrderNo(shopifyOrderId: string | number): string {
  const numeric = extractNumericShopifyId(shopifyOrderId);
  const tail = numeric.slice(-18);
  return sanitizeMerchantOrderNo(`SH${tail}`);
}

/**
 * A new MerchantOrderNo after the merchant explicitly reissues a confirmed
 * void or cancel. Generation 1 is the original number. Later generations use
 * `R2`, `R3`, … and never the automatic-retry suffixes `_2` / `_3`.
 */
export function buildReissueMerchantOrderNo(
  shopifyOrderId: string | number,
  generation: number,
): string {
  if (!Number.isInteger(generation) || generation <= 1) {
    return buildMerchantOrderNo(shopifyOrderId);
  }
  const suffix = `R${generation}`;
  const numeric = extractNumericShopifyId(shopifyOrderId);
  const maxDigits = Math.max(1, 20 - 2 - suffix.length);
  const tail = numeric.slice(-maxDigits);
  return sanitizeMerchantOrderNo(`SH${tail}${suffix}`);
}

/**
 * Parse Shopify REST `note_attributes` or GraphQL `customAttributes` into normalized invoice preference.
 */
export function parseOrderInvoiceAttributes(
  attributes: Array<{ key?: string; name?: string; value?: string | null }> = [],
): ParsedInvoiceAttributes {
  const map = new Map<string, string>();
  for (const attr of attributes) {
    const k = (attr.key ?? attr.name ?? "").trim();
    const v = (attr.value ?? "").trim();
    if (k) {
      map.set(k, v);
    }
  }

  const rawType = (map.get(EZPAY_ATTR_KEYS.invoiceType) ?? "").toLowerCase();
  const rawUbn = (map.get(EZPAY_ATTR_KEYS.buyerUbn) ?? "").trim();
  const rawLoveCode = (map.get(EZPAY_ATTR_KEYS.loveCode) ?? "").trim();
  const rawCarrierType = (map.get(EZPAY_ATTR_KEYS.carrierType) ?? "").trim();
  const rawCarrierNum = (map.get(EZPAY_ATTR_KEYS.carrierNum) ?? "").trim();
  const rawBuyerName = (map.get(EZPAY_ATTR_KEYS.buyerName) ?? "").trim();
  const rawPrintFlag = (map.get(EZPAY_ATTR_KEYS.printFlag) ?? "").toUpperCase();

  let invoiceType: InvoicePreferenceType = "personal";
  if (rawType === "company" || (rawType === "" && rawUbn !== "")) {
    invoiceType = "company";
  } else if (rawType === "donate" || (rawType === "" && rawLoveCode !== "")) {
    invoiceType = "donate";
  }

  let carrierType: "" | "0" | "1" | "2" = "";
  if (rawCarrierType === "0" || rawCarrierType === "1" || rawCarrierType === "2") {
    carrierType = rawCarrierType;
  }

  return {
    invoiceType,
    carrierType,
    carrierNum: rawCarrierNum,
    loveCode: rawLoveCode,
    buyerUbn: rawUbn,
    buyerName: rawBuyerName,
    printFlag:
      rawPrintFlag === "Y" || rawPrintFlag === "N" ? rawPrintFlag : undefined,
  };
}

/**
 * Normalize a Shopify REST order webhook payload into `NormalizedShopifyOrder`.
 */
export function normalizeRestOrderWebhook(
  payload: Record<string, unknown>,
): NormalizedShopifyOrder {
  const lineItemsRaw = Array.isArray(payload.line_items)
    ? (payload.line_items as Array<Record<string, unknown>>)
    : [];

  const shippingLinesRaw = Array.isArray(payload.shipping_lines)
    ? (payload.shipping_lines as Array<Record<string, unknown>>)
    : [];

  const shippingTotal = shippingLinesRaw.reduce((sum, s) => {
    return sum + Number(s.discounted_price ?? s.price ?? 0);
  }, 0);

  const customer =
    (payload.customer as Record<string, unknown> | undefined) ?? {};
  const billing =
    (payload.billing_address as Record<string, unknown> | undefined) ?? {};

  const customerFullName = [
    billing.last_name ?? customer.last_name ?? "",
    billing.first_name ?? customer.first_name ?? "",
  ]
    .map((x) => String(x).trim())
    .filter(Boolean)
    .join(" ");

  const billingAddr = [
    billing.zip,
    billing.province,
    billing.city,
    billing.address1,
    billing.address2,
  ]
    .map((x) => (x ? String(x).trim() : ""))
    .filter(Boolean)
    .join("");

  const noteAttributes = Array.isArray(payload.note_attributes)
    ? (payload.note_attributes as Array<{ name?: string; value?: string }>)
    : [];

  return {
    shopifyOrderId: extractNumericShopifyId(String(payload.id ?? "")),
    orderName: String(payload.name ?? `#${payload.order_number ?? payload.id ?? ""}`),
    email: String(payload.email ?? payload.contact_email ?? customer.email ?? "").trim(),
    customerName: customerFullName || String(billing.name ?? "消費者").trim(),
    billingAddress: billingAddr,
    totalPrice: Math.round(Number(payload.current_total_price ?? payload.total_price ?? 0)),
    totalShippingPrice: Math.round(shippingTotal),
    totalDiscounts: Math.round(Number(payload.current_total_discounts ?? payload.total_discounts ?? 0)),
    lineItems: lineItemsRaw.flatMap((item) => {
      const quantity = lineItemQuantity(item.current_quantity, item.quantity);
      if (quantity < 1) {
        return [];
      }
      const allocations = Array.isArray(item.discount_allocations)
        ? (item.discount_allocations as Array<Record<string, unknown>>)
        : [];
      const allocDiscount = allocations.reduce(
        (sum, d) => sum + Number(d.amount ?? 0),
        0,
      );
      const totalDiscount =
        allocDiscount > 0 ? allocDiscount : Number(item.total_discount ?? 0);

      return [
        {
          title: String(item.title ?? item.name ?? "商品"),
          variantTitle: stringOrEmpty(item.variant_title),
          quantity,
          unitPrice: Number(item.price ?? 0),
          totalDiscount,
          giftCard: item.gift_card === true,
          itemTaxType: lineItemTaxType(item),
        },
      ];
    }),
    attributes: noteAttributes,
    createdAt: typeof payload.created_at === "string" ? payload.created_at : undefined,
    currency: stringOrEmpty(payload.currency) || undefined,
    cancelledAt:
      typeof payload.cancelled_at === "string" && payload.cancelled_at
        ? payload.cancelled_at
        : null,
    financialStatus: stringOrEmpty(payload.financial_status) || null,
    fulfillmentStatus: stringOrEmpty(payload.fulfillment_status) || null,
    totalTip: Math.round(Number(payload.total_tip_received ?? 0)),
    taxesIncluded: payload.taxes_included === true,
  };
}

function stringOrEmpty(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function lineItemTaxType(
  item: Record<string, unknown>,
): "1" | "2" | "3" | undefined {
  const properties = Array.isArray(item.properties)
    ? (item.properties as Array<{ name?: string; value?: string }>)
    : [];
  const fromProperty = properties.find(
    (property) => (property.name ?? "").trim() === "ezpay_item_tax_type",
  );
  const raw = String(fromProperty?.value ?? item.ezpay_item_tax_type ?? "").trim();
  if (raw === "1" || raw === "2" || raw === "3") return raw;
  return undefined;
}

/** Strip control characters (ezPay INV10019). Optional max length is in Unicode code points. */
export function cleanText(value: string, maxChars?: number): string {
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (maxChars == null) return cleaned;
  return Array.from(cleaned).slice(0, maxChars).join("");
}

function itemDisplayTitle(title: string, variantTitle?: string): string {
  const variant = cleanText(variantTitle ?? "");
  const usableVariant =
    variant && variant.toLowerCase() !== "default title" ? variant : "";
  const combined = usableVariant ? `${title} ${usableVariant}` : title;
  return sanitizeItemTitle(combined, 30);
}

function sanitizeItemTitle(title: string, maxChars = 30): string {
  const cleaned = cleanText(title).replace(/\|/g, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(cleaned);
  return (chars.slice(0, maxChars).join("") || "商品").trim();
}

/**
 * Reconcile line items + shipping against a target integer amount (`targetSum`),
 * ensuring every item has integer `price >= 0`, `count >= 1`, `amt === count * price`,
 * and `sum(amt) === targetSum`.
 */
export function buildReconciledItems(
  rawItems: Array<{ title: string; count: number; targetLineTotal: number; unit?: string }>,
  targetSum: number,
  fallbackTitle = "網路商品",
): EzPayLineItemEntry[] {
  if (targetSum <= 0) {
    return [
      {
        name: sanitizeItemTitle(fallbackTitle),
        count: 1,
        unit: "式",
        price: Math.max(0, Math.round(targetSum)),
        amt: Math.max(0, Math.round(targetSum)),
      },
    ];
  }

  // First, filter out zero-dollar lines and compute initial positive entries
  const positiveSources = rawItems.filter((it) => it.targetLineTotal > 0 && it.count > 0);
  if (positiveSources.length === 0) {
    return [
      {
        name: sanitizeItemTitle(fallbackTitle),
        count: 1,
        unit: "式",
        price: targetSum,
        amt: targetSum,
      },
    ];
  }

  const totalRawSum = positiveSources.reduce((s, it) => s + it.targetLineTotal, 0);
  const scale = totalRawSum > 0 ? targetSum / totalRawSum : 1;

  const entries: EzPayLineItemEntry[] = [];
  for (const src of positiveSources) {
    const scaledLineTotal = Math.max(1, Math.round(src.targetLineTotal * scale));
    const unitPrice = Math.floor(scaledLineTotal / src.count);
    const remainder = scaledLineTotal - unitPrice * src.count;

    if (unitPrice > 0 && remainder === 0) {
      entries.push({
        name: sanitizeItemTitle(src.title, 30),
        count: src.count,
        unit: src.unit ?? "件",
        price: unitPrice,
        amt: unitPrice * src.count,
      });
    } else if (src.count > 1 && unitPrice > 0 && remainder > 0) {
      // Split 1 unit to absorb remainder while preserving count * price === amt
      entries.push({
        name: sanitizeItemTitle(src.title, 30),
        count: src.count - 1,
        unit: src.unit ?? "件",
        price: unitPrice,
        amt: unitPrice * (src.count - 1),
      });
      entries.push({
        name: sanitizeItemTitle(src.title, 30),
        count: 1,
        unit: src.unit ?? "件",
        price: unitPrice + remainder,
        amt: unitPrice + remainder,
      });
    } else {
      // Collapse into 1 式 when unit price would be < 1
      entries.push({
        name: sanitizeItemTitle(src.title, 30),
        count: 1,
        unit: "式",
        price: scaledLineTotal,
        amt: scaledLineTotal,
      });
    }
  }

  // Reconcile any rounding delta against targetSum
  let currentSum = entries.reduce((s, e) => s + e.amt, 0);
  let delta = targetSum - currentSum;

  if (delta !== 0) {
    // Prefer adjusting a count===1 entry without making price negative
    const singleIdx = entries.findIndex((e) => e.count === 1 && e.price + delta >= 1);
    if (singleIdx !== -1) {
      entries[singleIdx].price += delta;
      entries[singleIdx].amt = entries[singleIdx].price;
    } else if (delta > 0) {
      entries.push({
        name: "尾差調整",
        count: 1,
        unit: "式",
        price: delta,
        amt: delta,
      });
    } else {
      // Collapse to a single summary item when negative delta cannot be absorbed cleanly
      return [
        {
          name: sanitizeItemTitle(`${entries[0]?.name ?? fallbackTitle} 等`),
          count: 1,
          unit: "式",
          price: targetSum,
          amt: targetSum,
        },
      ];
    }
  }

  // Each ItemName is limited to 30 characters by the ezPay field rules.
  // A previous 280-character collapse of the pipe-joined names is not in the spec and was removed.

  // Final safety check
  currentSum = entries.reduce((s, e) => s + e.amt, 0);
  if (
    currentSum !== targetSum ||
    entries.some((e) => e.price < 0 || e.count < 1 || e.amt !== e.count * e.price)
  ) {
    return [
      {
        name: sanitizeItemTitle(fallbackTitle),
        count: 1,
        unit: "式",
        price: targetSum,
        amt: targetSum,
      },
    ];
  }

  return entries;
}

const TAIWAN_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * Compute `YYYY-MM-DD` after `days` calendar days in Taiwan time (`Asia/Taipei`, UTC+8).
 */
export function orderPricedAs(
  order: NormalizedShopifyOrder,
  totalAmt: number,
): NormalizedShopifyOrder {
  const amount = Math.max(0, Math.round(totalAmt));
  return {
    ...order,
    totalPrice: amount,
    totalShippingPrice: 0,
    totalDiscounts: 0,
    totalTip: 0,
    lineItems: [
      {
        title: order.lineItems[0]?.title || "原發票金額",
        quantity: 1,
        unitPrice: amount,
        totalDiscount: 0,
      },
    ],
  };
}

export function addDaysTaiwanYyyyMmDd(baseDate: Date, days: number): string {
  const shifted = new Date(baseDate.getTime() + TAIWAN_UTC_OFFSET_MS);
  shifted.setUTCDate(shifted.getUTCDate() + Math.max(1, Math.round(days)));
  return shifted.toISOString().slice(0, 10);
}

function invoiceTotal(
  order: NormalizedShopifyOrder,
  settings: ShopInvoiceMappingSettings,
): number {
  const total = Math.max(0, Math.round(order.totalPrice));
  if (settings.tipHandling === "exclude") {
    return Math.max(0, total - Math.max(0, Math.round(order.totalTip ?? 0)));
  }
  return total;
}

function strictShopTaxType(raw: string): "1" | "2" | "3" {
  if (raw === "1" || raw === "2" || raw === "3") return raw;
  throw new OrderInvoiceValidationError(
    "UNSUPPORTED_TAX_TYPE",
    `課稅別「${raw || "空白"}」不能使用，也不會改當成應稅。請在設定選擇 1、2 或 3。`,
  );
}

function customsClearanceFor(
  taxType: "1" | "2" | "3" | "9",
  settings: ShopInvoiceMappingSettings,
): "" | "1" | "2" {
  if (taxType !== "2") return "";
  const flag = settings.defaultCustomsClearance ?? "";
  if (flag !== "1" && flag !== "2") {
    throw new OrderInvoiceValidationError(
      "MISSING_CUSTOMS_CLEARANCE",
      "零稅率必須設定報關標記：1 非經海關出口，或 2 經海關出口。",
    );
  }
  return flag;
}

interface RawTaxLine {
  title: string;
  count: number;
  targetLineTotal: number;
  unit?: string;
  itemTaxType: "1" | "2" | "3";
}

function applyMixedTax(params: {
  settings: ShopInvoiceMappingSettings;
  category: "B2B" | "B2C";
  totalAmt: number;
  rawItems: RawTaxLine[];
  orderName: string;
}): {
  items: EzPayLineItemEntry[];
  amt: number;
  taxAmt: number;
  totalAmt: number;
  amtSales: number;
  amtZero: number;
  amtFree: number;
  customsClearance: "" | "1" | "2";
  itemTaxType: string;
} | null {
  if (!params.settings.mixedTaxEnabled) return null;
  const positive = params.rawItems.filter(
    (item) => item.targetLineTotal > 0 && item.count > 0,
  );
  const kinds = [...new Set(positive.map((item) => item.itemTaxType))].sort();
  if (kinds.length < 2) return null;
  const signature = kinds.join("");
  if (signature !== "12" && signature !== "13") {
    throw new OrderInvoiceValidationError(
      "INVALID_MIXED_TAX",
      "混合稅只允許應稅＋零稅率，或應稅＋免稅。",
    );
  }
  if (params.category === "B2B") {
    throw new OrderInvoiceValidationError(
      "INVALID_MIXED_TAX",
      "規格註明混合稅（TaxType=9）限 B2C。公司戶訂單不會改以混合稅開立。",
    );
  }
  const customsClearance =
    signature === "12" ? customsClearanceFor("2", params.settings) : "";

  const natural = positive.reduce((sum, item) => sum + item.targetLineTotal, 0);
  const scale = natural > 0 ? params.totalAmt / natural : 1;
  const scaled = positive.map((item) => ({
    ...item,
    targetLineTotal: Math.max(0, Math.round(item.targetLineTotal * scale)),
  }));
  const scaledSum = scaled.reduce((sum, item) => sum + item.targetLineTotal, 0);
  const delta = params.totalAmt - scaledSum;
  if (delta !== 0 && scaled.length > 0) {
    const taxable = scaled.find((item) => item.itemTaxType === "1") ?? scaled[0];
    taxable.targetLineTotal = Math.max(0, taxable.targetLineTotal + delta);
  }

  const items: EzPayLineItemEntry[] = [];
  for (const kind of ["1", "2", "3"] as const) {
    const group = scaled.filter((item) => item.itemTaxType === kind);
    const groupSum = group.reduce((sum, item) => sum + item.targetLineTotal, 0);
    if (groupSum <= 0) continue;
    const reconciled = buildReconciledItems(
      group,
      groupSum,
      `訂單 ${params.orderName}`,
    );
    for (const entry of reconciled) {
      items.push({ ...entry, itemTaxType: kind });
    }
  }

  const sumOf = (kind: "1" | "2" | "3") =>
    items.filter((item) => item.itemTaxType === kind).reduce((sum, item) => sum + item.amt, 0);
  const taxableInclusive = sumOf("1");
  const taxableSplit = splitTax(taxableInclusive, 5, "A");
  const amtZero = sumOf("2");
  const amtFree = sumOf("3");
  const amt = taxableSplit.amt + amtZero + amtFree;
  const taxAmt = taxableSplit.tax;
  return {
    items,
    amt,
    taxAmt,
    totalAmt: amt + taxAmt,
    amtSales: taxableSplit.amt,
    amtZero,
    amtFree,
    customsClearance,
    itemTaxType: items.map((item) => item.itemTaxType).join("|"),
  };
}

/**
 * Map a normalized Shopify order + shop settings into an `IssueInvoiceInput` payload for ezPay.
 * Throws `OrderInvoiceValidationError` when buyer explicitly selected an invoice type/carrier
 * with invalid UBN, mobile barcode, citizen certificate, or donation love code.
 */
export function mapShopifyOrderToEzPayIssue(
  order: NormalizedShopifyOrder,
  settings: ShopInvoiceMappingSettings,
  merchantOrderNo: string,
  overrideAttrs?: Partial<ParsedInvoiceAttributes>,
  nowDate: Date = new Date(),
): IssueInvoiceInput {
  const parsedAttrs = {
    ...parseOrderInvoiceAttributes(order.attributes),
    ...overrideAttrs,
  };

  const totalAmt = invoiceTotal(order, settings);
  const taxType = strictShopTaxType(settings.defaultTaxType);
  const taxRate = taxType === "1" ? settings.defaultTaxRate || 5 : 0;
  let customsClearance: "" | "1" | "2" = customsClearanceFor(taxType, settings);
  const split = splitTax(totalAmt, taxRate, "A");
  let amt = split.amt;
  let taxAmt = split.tax;
  let amtSales: number | undefined;
  let amtZero: number | undefined;
  let amtFree: number | undefined;
  let itemTaxTypeJoined = "";

  // Determine B2B vs B2C and strictly validate explicit customer selections
  let category: "B2B" | "B2C" = "B2C";
  let buyerUbn = "";
  let buyerName = cleanText(parsedAttrs.buyerName || order.customerName || "消費者");
  const contactEmail = order.email.trim();
  const emailOverLimit = Array.from(contactEmail).length > 50;
  const usableEmail = emailOverLimit ? "" : contactEmail;
  let carrierType: "" | "0" | "1" | "2" = "";
  let carrierNum = "";
  let loveCode = "";
  let printFlag: "Y" | "N" = "N";
  // Convenience-store kiosk printing needs its own ezPay contract.
// The test merchant rejects KioskPrintFlag=1 with INV90005, so leave it off
// unless a future setting opts in. Member carrier (type 2) does not need it.
let kioskPrintFlag: "" | "1" = "";

  if (parsedAttrs.invoiceType === "company") {
    const ubnCheck = validateTaiwanUbn(parsedAttrs.buyerUbn);
    if (!ubnCheck.valid) {
      throw new OrderInvoiceValidationError(
        "INVALID_BUYER_UBN",
        ubnCheck.error ?? "買受人選擇公司戶三聯式發票，但統一編號格式或檢查碼錯誤",
      );
    }
    if (!parsedAttrs.buyerName.trim()) {
      throw new OrderInvoiceValidationError(
        "MISSING_COMPANY_NAME",
        "買受人選擇公司戶三聯式發票，但未填寫公司抬頭",
      );
    }

    category = "B2B";
    buyerUbn = ubnCheck.normalized;
    buyerName = cleanText(parsedAttrs.buyerName, 60);
    // ezPay B2B rules: PrintFlag must be Y; CarrierType / LoveCode must be empty
    printFlag = "Y";
    carrierType = "";
    carrierNum = "";
    loveCode = "";
  } else {
    category = "B2C";
    buyerName = cleanText(buyerName, 30);

    if (parsedAttrs.invoiceType === "donate") {
      const loveCheck = validateLoveCodeFormat(parsedAttrs.loveCode);
      if (!loveCheck.valid) {
        throw new OrderInvoiceValidationError(
          "INVALID_LOVE_CODE",
          loveCheck.error ?? "買受人選擇捐贈發票，但愛心碼格式錯誤（須為 3~7 碼數字）",
        );
      }
      loveCode = loveCheck.normalized;
      printFlag = "N";
    } else if (parsedAttrs.carrierType === "0") {
      const mobileCheck = validateMobileBarcodeFormat(parsedAttrs.carrierNum);
      if (!mobileCheck.valid) {
        throw new OrderInvoiceValidationError(
          "INVALID_MOBILE_BARCODE",
          mobileCheck.error ?? "買受人選擇手機條碼載具，但手機條碼格式錯誤",
        );
      }
      carrierType = "0";
      carrierNum = mobileCheck.normalized;
      printFlag = "N";
    } else if (parsedAttrs.carrierType === "1") {
      const certCheck = validateCitizenCertFormat(parsedAttrs.carrierNum);
      if (!certCheck.valid) {
        throw new OrderInvoiceValidationError(
          "INVALID_CITIZEN_CERT",
          certCheck.error ?? "買受人選擇自然人憑證載具，但條碼格式錯誤",
        );
      }
      carrierType = "1";
      carrierNum = certCheck.normalized;
      printFlag = "N";
    } else if (parsedAttrs.carrierType === "2") {
      // ezPay CarrierType=2 requires a valid BuyerEmail; if order has no email (e.g. phone-only checkout), fall back to paper invoice instead of fabricating a fake email
      if (usableEmail) {
        carrierType = "2";
        carrierNum = (parsedAttrs.carrierNum || usableEmail).trim();
        printFlag = "N";
      } else {
        printFlag = "Y";
      }
    }

    // Fallback when no explicit carrier/loveCode was chosen
    if (!loveCode && !carrierType && printFlag !== "Y") {
      if (parsedAttrs.printFlag === "Y" || settings.defaultB2cCarrierMode === "print") {
        printFlag = "Y";
      } else if (usableEmail) {
        carrierType = "2";
        carrierNum = usableEmail;
        printFlag = "N";
      } else {
        printFlag = "Y";
      }
    }
  }

  if (emailOverLimit && !loveCode) {
    carrierType = "";
    carrierNum = "";
    printFlag = "Y";
  }
  const buyerEmail = usableEmail;

  const fallbackItemTax = taxType === "2" || taxType === "3" ? taxType : "1";
  const rawItems: RawTaxLine[] = order.lineItems.map((li) => ({
    title: itemDisplayTitle(li.title, li.variantTitle),
    count: li.quantity,
    targetLineTotal: Math.max(0, Math.round(li.unitPrice * li.quantity - li.totalDiscount)),
    unit: "件",
    itemTaxType: li.itemTaxType ?? fallbackItemTax,
  }));

  if (order.totalShippingPrice > 0) {
    rawItems.push({
      title: "運費",
      count: 1,
      targetLineTotal: Math.round(order.totalShippingPrice),
      unit: "式",
      itemTaxType: fallbackItemTax,
    });
  }

  const mixed = applyMixedTax({
    settings,
    category,
    totalAmt,
    rawItems,
    orderName: order.orderName,
  });
  let items: EzPayLineItemEntry[];
  if (mixed) {
    items = mixed.items;
    amt = mixed.amt;
    taxAmt = mixed.taxAmt;
    amtSales = mixed.amtSales;
    amtZero = mixed.amtZero;
    amtFree = mixed.amtFree;
    customsClearance = mixed.customsClearance;
    itemTaxTypeJoined = mixed.itemTaxType;
  } else {
    const targetItemSum = category === "B2B" ? amt : totalAmt;
    items = buildReconciledItems(rawItems, targetItemSum, `訂單 ${order.orderName}`);
  }
  const resolvedTaxType = mixed ? "9" : taxType;
  const resolvedTaxRate = mixed ? 5 : taxRate;
  const resolvedTotal = mixed ? mixed.totalAmt : totalAmt;

  let status: "0" | "1" | "3" = "1";
  let createStatusTime = "";
  if (settings.issueMode === "wait_trigger") {
    status = "0";
  } else if (settings.issueMode === "scheduled") {
    status = "3";
    createStatusTime = addDaysTaiwanYyyyMmDd(nowDate, settings.scheduleDays || 7);
  }

  const emailNote = emailOverLimit ? "聯絡信箱超過50字改紙本" : "";
  return {
    merchantOrderNo: sanitizeMerchantOrderNo(merchantOrderNo),
    status,
    createStatusTime,
    category,
    buyerName,
    buyerUbn,
    buyerAddress: cleanText(order.billingAddress, 100),
    buyerEmail,
    carrierType,
    carrierNum,
    loveCode,
    printFlag,
    kioskPrintFlag,
    taxType: resolvedTaxType,
    taxRate: resolvedTaxRate,
    customsClearance,
    amt,
    amtSales,
    amtZero,
    amtFree,
    taxAmt,
    totalAmt: resolvedTotal,
    itemName: items.map((i) => i.name).join("|"),
    itemCount: items.map((i) => String(i.count)).join("|"),
    itemUnit: items.map((i) => i.unit).join("|"),
    itemPrice: items.map((i) => String(i.price)).join("|"),
    itemAmt: items.map((i) => String(i.amt)).join("|"),
    itemTaxType: itemTaxTypeJoined || undefined,
    comment: cleanText(`Shopify ${order.orderName} ${emailNote}`, 200),
  };
}

/**
 * Map a refund amount / item description into ezPay `IssueAllowanceInput`.
 * For B2C tax-inclusive invoices, `ItemTaxAmt` is `"0"` per ezPay allowance spec (`EZP_INVI_1.2.2` Ch.6).
 * For B2B, `ItemPrice` is untaxed and `ItemTaxAmt` holds tax amount so `ItemAmt + ItemTaxAmt === TotalAmt`.
 */
export function buildAllowanceInput(params: {
  invoiceNumber: string;
  merchantOrderNo: string;
  category: "B2B" | "B2C";
  taxType?: "1" | "2" | "3" | "9" | string;
  taxRate?: number;
  refundAmount: number;
  itemName?: string;
  buyerEmail?: string;
  confirmImmediately?: boolean;
}): IssueAllowanceInput {
  const totalAmt = Math.max(1, Math.round(params.refundAmount));
  const cleanName = sanitizeItemTitle(params.itemName || "訂單退款折讓");

  if (params.category === "B2B") {
    const effectiveTaxType = params.taxType ?? "1";
    const effectiveTaxRate =
      effectiveTaxType === "1" ? (params.taxRate ?? 5) : 0;
    const split = splitTax(
      totalAmt,
      effectiveTaxRate,
      "A" satisfies TaxSplitStrategy,
    );
    const untaxed = split.amt;
    const taxAmt = split.tax;
    return {
      invoiceNo: params.invoiceNumber,
      merchantOrderNo: params.merchantOrderNo,
      itemName: cleanName,
      itemCount: "1",
      itemUnit: "式",
      itemPrice: String(untaxed),
      itemAmt: String(untaxed),
      itemTaxAmt: String(taxAmt),
      totalAmt,
      buyerEmail: params.buyerEmail ?? "",
      status: params.confirmImmediately === false ? "0" : "1",
    };
  }

  return {
    invoiceNo: params.invoiceNumber,
    merchantOrderNo: params.merchantOrderNo,
    itemName: cleanName,
    itemCount: "1",
    itemUnit: "式",
    itemPrice: String(totalAmt),
    itemAmt: String(totalAmt),
    itemTaxAmt: "0",
    totalAmt,
    buyerEmail: params.buyerEmail ?? "",
    status: params.confirmImmediately === false ? "0" : "1",
  };
}
