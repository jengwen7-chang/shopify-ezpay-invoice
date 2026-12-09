/**
 * Pure decisions for ezPay responses that might already have created an invoice.
 * Kept free of I/O so the webhook, the admin buttons, and the background job share one rule.
 */

export const DEFAULT_EZPAY_TIMEOUT_MS = 20_000;

/** How long a PENDING row must sit before a new trigger will query ezPay instead of waiting. */
export const STALE_PENDING_AFTER_MS = 45_000;

export const ISSUE_LOCK_TTL_MS = 70_000;

/**
 * How often the background job looks at invoices still waiting on ezPay,
 * and the minimum gap before that job may query or issue the same merchant order number again.
 */
export const CONFIRM_RECHECK_INTERVAL_MS = 5 * 60 * 1000;

/** Merchant-visible alert: still unconfirmed after this long. */
export const PENDING_CONFIRMATION_ALERT_AFTER_MS = 60 * 60 * 1000;

/** Repeating check interval. Values below five minutes use the default. */
export function invoiceConfirmIntervalMs(raw: string | undefined): number {
  const parsed = Number(raw);
  if (
    Number.isFinite(parsed) &&
    parsed >= CONFIRM_RECHECK_INTERVAL_MS &&
    parsed <= 60 * 60 * 1000
  ) {
    return parsed;
  }
  return CONFIRM_RECHECK_INTERVAL_MS;
}

export const PENDING_CONFIRMATION_STATUS = "PENDING_CONFIRMATION";

/** ezPay says this MerchantOrderNo was already used. Query; do not mint a new number. */
export const DUPLICATE_MERCHANT_ORDER_STATUS = "LIB10003";

/** invoice_search: no invoice for this MerchantOrderNo + TotalAmt. */
export const INVOICE_NOT_FOUND_STATUS = "INV20006";

/**
 * The call may have reached ezPay. A missing, timed-out, or unreadable response
 * is not proof that no invoice exists.
 */
export const AMBIGUOUS_EZPAY_STATUSES = new Set([
  "KEY10014",
  "NOR10001",
  "INV10021",
  "CHECKCODE_MISMATCH",
  "NETWORK_AMBIGUOUS_ERROR",
]);

/** An invoice ezPay already accepted. A second issue must not be created. */
export const LIVE_INVOICE_STATUSES = [
  "ISSUED",
  "WAITING_TRIGGER",
  "SCHEDULED",
  "ALLOWANCE_PARTIAL",
  "ALLOWANCE_FULL",
  "CANCEL_PENDING_MANUAL",
  "NEEDS_MANUAL",
] as const;

export const LOCAL_PREFLIGHT_ERROR_CODES = [
  "CONFIG_ERROR",
  "INVALID_BUYER_UBN",
  "MISSING_COMPANY_NAME",
  "INVALID_LOVE_CODE",
  "INVALID_MOBILE_BARCODE",
  "INVALID_CITIZEN_CERT",
  "MISSING_BUYER_EMAIL",
  "MISSING_CUSTOMS_CLEARANCE",
  "UNSUPPORTED_TAX_TYPE",
  "INVALID_MIXED_TAX",
  "CURRENCY_NOT_TWD",
  "ORDER_CANCELLED",
  "ORDER_NOT_PAYABLE",
  "GIFT_CARD_MANUAL",
] as const;

export {
  SYSTEMIC_ERROR_CODES,
  AUTO_RESEND_STOP_AFTER_MS,
  isSystemicIssueError,
  isPendingConfirmationAutoResendStopped,
} from "./invoice-policy";

const LOCAL_PREFLIGHT_ERROR_CODE_SET = new Set<string>(LOCAL_PREFLIGHT_ERROR_CODES);

export interface EzPayOutcomeLike {
  status: string;
  httpStatus?: number;
}

export function isLocalPreflightError(code: string | null | undefined): boolean {
  return LOCAL_PREFLIGHT_ERROR_CODE_SET.has(code ?? "");
}

/**
 * A FAILED row that may already exist at ezPay. The next trigger must query this
 * MerchantOrderNo instead of treating the failure as "safe to ignore" or minting
 * another number. Covers new ambiguous codes and older rows saved before this
 * state existed (no response body, or KEY10014 / NOR10001).
 */
export function isAmbiguousFailureRecord(record: {
  status: string;
  lastErrorCode: string | null;
  rawResponseJson?: string | null;
}): boolean {
  if (
    record.status === PENDING_CONFIRMATION_STATUS ||
    record.status === "PENDING"
  ) {
    return true;
  }
  if (record.status !== "FAILED" || isLocalPreflightError(record.lastErrorCode)) {
    return false;
  }
  if (AMBIGUOUS_EZPAY_STATUSES.has(record.lastErrorCode ?? "")) {
    return true;
  }
  if (record.lastErrorCode === DUPLICATE_MERCHANT_ORDER_STATUS) {
    return true;
  }
  return record.rawResponseJson == null || record.rawResponseJson === "";
}

export function isAmbiguousEzPayOutcome(res: EzPayOutcomeLike): boolean {
  if ((res.httpStatus ?? 0) >= 500) {
    return true;
  }
  return AMBIGUOUS_EZPAY_STATUSES.has(res.status);
}

export function isDuplicateMerchantOrderOutcome(res: EzPayOutcomeLike): boolean {
  return res.status === DUPLICATE_MERCHANT_ORDER_STATUS && (res.httpStatus ?? 200) < 500;
}

/** Ambiguous transport/status, or LIB10003: look the number up before issuing again. */
export function outcomeNeedsQuery(res: EzPayOutcomeLike): boolean {
  return isAmbiguousEzPayOutcome(res) || isDuplicateMerchantOrderOutcome(res);
}

/**
 * Only a 2xx INV20006 is "this number was not issued".
 * A 5xx body that happens to say INV20006 is still ambiguous.
 */
export function isDefinitiveInvoiceNotFound(res: EzPayOutcomeLike): boolean {
  return (
    res.status === INVOICE_NOT_FOUND_STATUS && (res.httpStatus ?? 200) < 500
  );
}

export function invoiceIssueNeedsWebhookRetry(record: {
  status: string;
}): boolean {
  return (
    record.status === PENDING_CONFIRMATION_STATUS || record.status === "PENDING"
  );
}

export function isConfirmationOverdue(
  updatedAt: Date,
  now: Date = new Date(),
): boolean {
  return now.getTime() - updatedAt.getTime() >= PENDING_CONFIRMATION_ALERT_AFTER_MS;
}

export function isFreshPendingRecord(
  record: { status: string; updatedAt: Date },
  now: Date = new Date(),
): boolean {
  return (
    record.status === "PENDING" &&
    now.getTime() - record.updatedAt.getTime() < STALE_PENDING_AFTER_MS
  );
}

export function activeSlotFor(shop: string, shopifyOrderId: string): string {
  return `${shop}:${shopifyOrderId}`;
}
