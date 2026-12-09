/**
 * Pure invoice rules shared by webhooks, the admin UI, and tests.
 * No database and no ezPay calls.
 */

import { addDaysTaiwanYyyyMmDd } from "./order-mapper";

export const AUTO_RESEND_STOP_AFTER_MS = 24 * 60 * 60 * 1000;
export const WAITING_TRIGGER_STALE_MS = 7 * 24 * 60 * 60 * 1000;
export const RECONCILE_INTERVAL_MS = 20 * 60 * 60 * 1000;
export const VOID_RETRY_LIMIT = 3;

export const SYSTEMIC_ERROR_CODES = [
  "KEY10002",
  "KEY10006",
  "INV90005",
  "INV90006",
] as const;

const SYSTEMIC_ERROR_CODE_SET = new Set<string>(SYSTEMIC_ERROR_CODES);

export const VOID_NEEDS_MANUAL_CODES = ["LIB10008", "LIB10007", "INV70002"] as const;

const VOID_NEEDS_MANUAL_SET = new Set<string>(VOID_NEEDS_MANUAL_CODES);

export const BLOCKED_FINANCIAL_STATUSES = [
  "voided",
  "refunded",
  "pending",
  "unpaid",
] as const;

export interface ShopChannel {
  environment: "sandbox" | "production";
  merchantId: string;
}

export interface IssueBlock {
  status: "SKIPPED";
  code: string;
  message: string;
}

export function isSystemicIssueError(code: string | null | undefined): boolean {
  return SYSTEMIC_ERROR_CODE_SET.has(code ?? "");
}

export function voidFailureDisposition(
  code: string | null | undefined,
): "manual" | "retry_next_day" | "keep" {
  if (code === "LIB10009") return "retry_next_day";
  if (VOID_NEEDS_MANUAL_SET.has(code ?? "")) return "manual";
  return "keep";
}

export function shopChannel(settings: {
  ezpayEnvironment?: string | null;
  ezpayMerchantId?: string | null;
}): ShopChannel {
  return {
    environment: settings.ezpayEnvironment === "production" ? "production" : "sandbox",
    merchantId: (settings.ezpayMerchantId ?? "").trim(),
  };
}

/**
 * A record counts for the shop's current channel when the environment matches
 * and, if both sides have a merchant id, those match too. Blank merchant ids
 * are legacy rows backfilled to the environment they were issued in.
 */
export function invoiceMatchesChannel(
  record: { environment?: string | null; merchantId?: string | null },
  channel: ShopChannel,
): boolean {
  const recordEnv = record.environment === "production" ? "production" : "sandbox";
  if (recordEnv !== channel.environment) return false;
  const recordMerchant = (record.merchantId ?? "").trim();
  if (recordMerchant && channel.merchantId && recordMerchant !== channel.merchantId) {
    return false;
  }
  return true;
}

export function countsAsLiveInvoice(record: {
  status: string;
  invoiceNumber?: string | null;
}): boolean {
  if (record.status === "NEEDS_MANUAL") {
    return Boolean(record.invoiceNumber);
  }
  return (
    record.status === "ISSUED" ||
    record.status === "WAITING_TRIGGER" ||
    record.status === "SCHEDULED" ||
    record.status === "ALLOWANCE_PARTIAL" ||
    record.status === "ALLOWANCE_FULL" ||
    record.status === "CANCEL_PENDING_MANUAL"
  );
}

export function issueBlockForOrder(
  order: {
    cancelledAt?: string | null;
    financialStatus?: string | null;
    currency?: string | null;
    lineItems?: Array<{ giftCard?: boolean }>;
  },
  settings: { giftCardInvoiceMode?: string | null },
): IssueBlock | null {
  if (order.cancelledAt) {
    return {
      status: "SKIPPED",
      code: "ORDER_CANCELLED",
      message: "訂單已取消，不開立發票。",
    };
  }
  const financial = (order.financialStatus ?? "").trim().toLowerCase();
  if ((BLOCKED_FINANCIAL_STATUSES as readonly string[]).includes(financial)) {
    return {
      status: "SKIPPED",
      code: "ORDER_NOT_PAYABLE",
      message: `訂單付款狀態為 ${financial}，不開立發票。`,
    };
  }
  const currency = (order.currency ?? "TWD").trim().toUpperCase();
  if (currency !== "TWD") {
    return {
      status: "SKIPPED",
      code: "CURRENCY_NOT_TWD",
      message: `電子發票必須以新台幣開立，此訂單幣別為 ${currency}。`,
    };
  }
  const giftMode = settings.giftCardInvoiceMode ?? "include";
  const items = order.lineItems ?? [];
  if (giftMode === "manual" && items.some((item) => item.giftCard)) {
    const onlyGiftCards = items.length > 0 && items.every((item) => item.giftCard);
    return {
      status: "SKIPPED",
      code: "GIFT_CARD_MANUAL",
      message: onlyGiftCards
        ? "整張訂單都是禮品卡。禮品卡的開立時點待會計確認，已列為待人工，沒有自動開立。"
        : "訂單含禮品卡。禮品卡的開立時點待會計確認，已列為待人工，沒有自動開立。",
    };
  }
  return null;
}

/** Shipped (or partially shipped) orders are not auto-voided. */
export function orderIsShipped(fulfillmentStatus: string | null | undefined): boolean {
  const value = (fulfillmentStatus ?? "").trim().toLowerCase();
  if (!value || value === "unfulfilled" || value === "null") return false;
  return true;
}

export function remainAfterAllowanceTouch(
  action: "C" | "D",
  invoiceRemainAmt: number,
  allowanceAmt: number,
): number {
  if (action === "D") return Math.max(0, Math.round(invoiceRemainAmt));
  return Math.max(0, Math.round(invoiceRemainAmt) - Math.round(allowanceAmt));
}

export function allowanceStatusAfterRemain(remainAmt: number): "ALLOWANCE_FULL" | "ALLOWANCE_PARTIAL" {
  return remainAmt === 0 ? "ALLOWANCE_FULL" : "ALLOWANCE_PARTIAL";
}

export function isPendingConfirmationAutoResendStopped(
  createdAt: Date,
  now: Date = new Date(),
): boolean {
  return now.getTime() - createdAt.getTime() >= AUTO_RESEND_STOP_AFTER_MS;
}

export function isWaitingTriggerStale(
  createdAt: Date,
  now: Date = new Date(),
): boolean {
  return now.getTime() - createdAt.getTime() >= WAITING_TRIGGER_STALE_MS;
}

const TAIWAN_OFFSET_MS = 8 * 60 * 60 * 1000;

export function taiwanYyyyMmDd(date: Date): string {
  return new Date(date.getTime() + TAIWAN_OFFSET_MS).toISOString().slice(0, 10);
}

/** Last calendar day of the bimonthly filing period that contains `yyyyMmDd`. */
export function filingPeriodEndYyyyMmDd(yyyyMmDd: string): string {
  const [yearText, monthText] = yyyyMmDd.split("-");
  const year = Number(yearText);
  const month = Number(monthText);
  const endMonth = month % 2 === 0 ? month : month + 1;
  const last = new Date(Date.UTC(year, endMonth, 0));
  const day = String(last.getUTCDate()).padStart(2, "0");
  const mm = String(endMonth).padStart(2, "0");
  return `${year}-${mm}-${day}`;
}

export function scheduleCrossesFilingPeriod(now: Date, days: number): boolean {
  const today = taiwanYyyyMmDd(now);
  const issueDate = addDaysTaiwanYyyyMmDd(now, Math.max(1, Math.round(days || 7)));
  return issueDate > filingPeriodEndYyyyMmDd(today);
}

export function nextTaiwanVoidRetryAt(now: Date): Date {
  const shifted = new Date(now.getTime() + TAIWAN_OFFSET_MS);
  shifted.setUTCDate(shifted.getUTCDate() + 1);
  shifted.setUTCHours(0, 10, 0, 0);
  return new Date(shifted.getTime() - TAIWAN_OFFSET_MS);
}

export function automationWarning(settings: {
  autoVoidOnCancel: boolean;
  autoAllowanceOnRefund: boolean;
}): string | null {
  if (settings.autoVoidOnCancel && settings.autoAllowanceOnRefund) return null;
  const parts: string[] = [];
  if (!settings.autoVoidOnCancel) parts.push("取消訂單不會自動作廢發票");
  if (!settings.autoAllowanceOnRefund) parts.push("退款不會自動開立折讓");
  return `${parts.join("，")}，請人工處理。`;
}

export function isPrintPending(record: {
  status: string;
  printFlag: string;
  printedAt: Date | null;
  invoiceNumber?: string | null;
}): boolean {
  return (
    Boolean(record.invoiceNumber) &&
    record.printFlag === "Y" &&
    record.printedAt == null &&
    (record.status === "ISSUED" ||
      record.status === "ALLOWANCE_PARTIAL" ||
      record.status === "NEEDS_MANUAL")
  );
}

export function isManualQueueRow(record: {
  status: string;
  lastErrorCode?: string | null;
  warningCode?: string | null;
}): boolean {
  return (
    record.status === "NEEDS_MANUAL" ||
    record.lastErrorCode === "GIFT_CARD_MANUAL" ||
    record.warningCode === "REFUND_EXCEEDS_REMAIN"
  );
}

export function isFailedAllowance(record: { status: string }): boolean {
  return record.status === "FAILED";
}

export interface ReissueAllowance {
  status: string;
}

export function reissueBlockReason(
  record: { status: string; loveCode?: string | null; totalAmt?: number },
  allowances: ReissueAllowance[],
): string | null {
  if (record.status !== "VOIDED" && record.status !== "CANCELLED") {
    return "只有已作廢或已取消的發票可以換新編號重開。";
  }
  if ((record.loveCode ?? "").trim()) {
    return "這張發票已捐贈。捐贈後是否可改開尚未確認，系統不會自動重開。";
  }
  const blocking = allowances.some(
    (row) => row.status === "CONFIRMED" || row.status === "WAITING_CONFIRM",
  );
  if (blocking) {
    return "此發票已有折讓，不能作廢後重開。請改對剩餘金額開折讓。";
  }
  return null;
}

export interface RefundAmountDecision {
  action: "amount" | "retry" | "skip";
  amount: number;
  reason?: string;
}

export function resolveRefundAmount(body: {
  transactions?: Array<Record<string, unknown>>;
  refund_line_items?: Array<Record<string, unknown>>;
  shipping?: { amount?: unknown; tax?: unknown } | null;
  taxes_included?: boolean | null;
}): RefundAmountDecision {
  const transactions = Array.isArray(body.transactions) ? body.transactions : [];
  const refundTxs = transactions.filter((tx) => tx.kind === "refund");
  if (refundTxs.some((tx) => String(tx.status ?? "") === "pending")) {
    return {
      action: "retry",
      amount: 0,
      reason: "退款交易尚未成功，稍後再試，不會把金額當成 0。",
    };
  }
  const successTotal = refundTxs.reduce((sum, tx) => {
    if (tx.status === "success") return sum + Number(tx.amount ?? 0);
    return sum;
  }, 0);
  if (refundTxs.length > 0) {
    const amount = Math.round(successTotal);
    return amount > 0
      ? { action: "amount", amount }
      : { action: "skip", amount: 0 };
  }

  const taxesIncluded = body.taxes_included !== false;
  const lines = Array.isArray(body.refund_line_items) ? body.refund_line_items : [];
  let amount = 0;
  for (const item of lines) {
    const subtotal = Number(item.subtotal ?? 0);
    const tax = Number(item.total_tax ?? 0);
    amount += taxesIncluded ? subtotal : subtotal + tax;
  }
  if (body.shipping && typeof body.shipping === "object") {
    amount += Number(body.shipping.amount ?? 0);
    if (!taxesIncluded) amount += Number(body.shipping.tax ?? 0);
  }
  const rounded = Math.round(amount);
  return rounded > 0
    ? { action: "amount", amount: rounded }
    : { action: "skip", amount: 0 };
}

export function refundItemTitle(body: {
  refund_line_items?: Array<Record<string, unknown>>;
}): string {
  const lines = Array.isArray(body.refund_line_items) ? body.refund_line_items : [];
  const names = lines
    .map((item) => {
      const line = item.line_item as Record<string, unknown> | undefined;
      return String(line?.title ?? line?.name ?? item.title ?? "").trim();
    })
    .filter(Boolean);
  const joined = names.join("、");
  return joined || "訂單退款折讓";
}

export interface ReconcileOrderInput {
  id: string;
  name: string;
  currentTotalPrice: number;
  financialStatus?: string | null;
  cancelledAt?: string | null;
}

export interface ReconcileInvoiceInput {
  shopifyOrderId: string;
  status: string;
  totalAmt: number;
  createdAt: Date;
  invoiceNumber?: string | null;
}

export interface ReconcileFinding {
  shopifyOrderId: string;
  orderName: string;
  kind: "missing" | "stale" | "amount_mismatch";
  detail: string;
}

export function reconcilePaidOrders(
  orders: ReconcileOrderInput[],
  invoices: ReconcileInvoiceInput[],
  now: Date = new Date(),
): ReconcileFinding[] {
  const byOrder = new Map<string, ReconcileInvoiceInput[]>();
  for (const invoice of invoices) {
    const list = byOrder.get(invoice.shopifyOrderId) ?? [];
    list.push(invoice);
    byOrder.set(invoice.shopifyOrderId, list);
  }
  const findings: ReconcileFinding[] = [];
  for (const order of orders) {
    const financial = (order.financialStatus ?? "paid").toLowerCase();
    if (financial !== "paid" || order.cancelledAt || order.currentTotalPrice <= 0) {
      continue;
    }
    const rows = byOrder.get(order.id) ?? [];
    const live = rows.find((row) =>
      countsAsLiveInvoice({
        status: row.status,
        invoiceNumber: row.invoiceNumber,
      }),
    );
    const stale = rows.find(
      (row) =>
        (row.status === "FAILED" ||
          row.status === "PENDING" ||
          row.status === "PENDING_CONFIRMATION") &&
        isPendingConfirmationAutoResendStopped(row.createdAt, now),
    );
    if (!live && !rows.some((row) => row.status === "SKIPPED")) {
      if (stale) {
        findings.push({
          shopifyOrderId: order.id,
          orderName: order.name,
          kind: "stale",
          detail: `發票狀態 ${stale.status} 已超過 24 小時。`,
        });
      } else if (rows.length === 0) {
        findings.push({
          shopifyOrderId: order.id,
          orderName: order.name,
          kind: "missing",
          detail: "已付款訂單沒有發票紀錄。",
        });
      }
      continue;
    }
    if (live && live.totalAmt !== Math.round(order.currentTotalPrice)) {
      findings.push({
        shopifyOrderId: order.id,
        orderName: order.name,
        kind: "amount_mismatch",
        detail: `發票金額 ${live.totalAmt} 與訂單金額 ${Math.round(order.currentTotalPrice)} 不同。`,
      });
    }
  }
  return findings;
}

export function shouldRunDailyReconcile(
  lastAt: Date | null | undefined,
  now: Date = new Date(),
): boolean {
  if (!lastAt) return true;
  return now.getTime() - lastAt.getTime() >= RECONCILE_INTERVAL_MS;
}

export interface RedactableInvoice {
  buyerEmail: string;
  buyerName: string;
  buyerAddress: string;
  category: string;
  status: string;
  carrierType: string;
  carrierNum: string;
  rawRequestJson: string | null;
  rawResponseJson: string | null;
}

export interface RedactedInvoiceFields {
  buyerEmail: string;
  buyerName: string;
  buyerAddress: string;
  carrierNum: string;
  rawRequestJson: string | null;
  rawResponseJson: string | null;
}

const CURRENT_NAME_REDACT_STATUSES = new Set([
  "PENDING",
  "PENDING_CONFIRMATION",
  "WAITING_TRIGGER",
  "FAILED",
  "CANCELLED",
  "SKIPPED",
  "QUEUED",
]);

export function emailMatches(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}

/**
 * `current` keeps today's behavior: clear email and address, and clear the
 * buyer name only on not-yet-issued B2C rows.
 * `anonymize_keep_invoice` also clears stored payloads, the buyer name, and
 * an email-shaped carrier. Invoice numbers are left for the caller to keep.
 * Which mode runs is a setting; legal review is still open.
 */
export function redactInvoiceFields(
  record: RedactableInvoice,
  email: string,
  mode: string,
): RedactedInvoiceFields | null {
  if (!email.trim() || !emailMatches(record.buyerEmail, email)) return null;
  if (mode === "anonymize_keep_invoice") {
    const carrierIsEmail =
      record.carrierType === "2" || record.carrierNum.includes("@");
    return {
      buyerEmail: "",
      buyerName: "",
      buyerAddress: "",
      carrierNum: carrierIsEmail ? "" : record.carrierNum,
      rawRequestJson: null,
      rawResponseJson: null,
    };
  }
  const clearName =
    record.category === "B2C" && CURRENT_NAME_REDACT_STATUSES.has(record.status);
  return {
    buyerEmail: "",
    buyerName: clearName ? "[REDACTED]" : record.buyerName,
    buyerAddress: "",
    carrierNum: record.carrierNum,
    rawRequestJson: record.rawRequestJson,
    rawResponseJson: record.rawResponseJson,
  };
}

export function trustedClientIp(request: { headers: { get(name: string): string | null } }): string {
  const shopify = request.headers.get("x-shopify-client-ip")?.trim();
  if (shopify) return shopify;
  const fly = request.headers.get("fly-client-ip")?.trim();
  if (fly) return fly;
  const cloudflare = request.headers.get("cf-connecting-ip")?.trim();
  if (cloudflare) return cloudflare;
  return "unknown";
}

export function buyerFacingInvoice(record: {
  status: string;
  invoiceNumber?: string | null;
  randomNum?: string | null;
}): { invoiceNumber: string; randomNum: string; voided: boolean; label: string } {
  const voided = record.status === "VOIDED" || record.status === "CANCELLED";
  const invoiceNumber = record.invoiceNumber || "";
  const randomNum = record.randomNum || "";
  const label = voided
    ? `發票 ${invoiceNumber || "—"} 已作廢`
    : `發票號碼 ${invoiceNumber || "—"}，隨機碼 ${randomNum || "—"}`;
  return { invoiceNumber, randomNum, voided, label };
}

export function allowanceConfirmImmediately(mode: string | null | undefined): boolean {
  return mode !== "wait";
}

export function needsManualHint(remainAmt: number): string {
  return `請改開折讓。建議折讓金額為剩餘金額 $${Math.max(0, Math.round(remainAmt))}。`;
}
