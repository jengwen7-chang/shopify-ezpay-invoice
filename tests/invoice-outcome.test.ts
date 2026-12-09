import { describe, expect, it } from "vitest";
import {
  CONFIRM_RECHECK_INTERVAL_MS,
  PENDING_CONFIRMATION_ALERT_AFTER_MS,
  invoiceConfirmIntervalMs,
  invoiceIssueNeedsWebhookRetry,
  isAmbiguousEzPayOutcome,
  isAmbiguousFailureRecord,
  isConfirmationOverdue,
  isDefinitiveInvoiceNotFound,
  isDuplicateMerchantOrderOutcome,
  outcomeNeedsQuery,
} from "../app/services/invoice-outcome";

describe("ezPay ambiguous outcome rules", () => {
  it("rechecks a pending confirmation on a fixed five-minute interval", () => {
    expect(CONFIRM_RECHECK_INTERVAL_MS).toBe(5 * 60 * 1000);
    expect(invoiceConfirmIntervalMs(undefined)).toBe(CONFIRM_RECHECK_INTERVAL_MS);
    expect(invoiceConfirmIntervalMs("60000")).toBe(CONFIRM_RECHECK_INTERVAL_MS);
    expect(invoiceConfirmIntervalMs("120000")).toBe(CONFIRM_RECHECK_INTERVAL_MS);
    expect(invoiceConfirmIntervalMs("600000")).toBe(600_000);
  });

  it("treats timeout, transport, signature, and abnormal-termination codes as query-first", () => {
    for (const status of [
      "KEY10014",
      "NOR10001",
      "INV10021",
      "CHECKCODE_MISMATCH",
      "NETWORK_AMBIGUOUS_ERROR",
    ]) {
      expect(outcomeNeedsQuery({ status })).toBe(true);
    }
    expect(isAmbiguousEzPayOutcome({ status: "INV10012", httpStatus: 500 })).toBe(
      true,
    );
    expect(isDefinitiveInvoiceNotFound({ status: "INV20006", httpStatus: 500 })).toBe(
      false,
    );
  });

  it("treats LIB10003 as go-query and only a 2xx INV20006 as not found", () => {
    expect(isDuplicateMerchantOrderOutcome({ status: "LIB10003" })).toBe(true);
    expect(outcomeNeedsQuery({ status: "LIB10003" })).toBe(true);
    expect(isDefinitiveInvoiceNotFound({ status: "INV20006", httpStatus: 200 })).toBe(
      true,
    );
    expect(isAmbiguousEzPayOutcome({ status: "INV90005", httpStatus: 200 })).toBe(
      false,
    );
  });

  it("asks Shopify to retry while confirmation is still open", () => {
    expect(invoiceIssueNeedsWebhookRetry({ status: "PENDING_CONFIRMATION" })).toBe(
      true,
    );
    expect(invoiceIssueNeedsWebhookRetry({ status: "PENDING" })).toBe(true);
    expect(invoiceIssueNeedsWebhookRetry({ status: "ISSUED" })).toBe(false);
    expect(invoiceIssueNeedsWebhookRetry({ status: "FAILED" })).toBe(false);
  });

  it("flags confirmation older than one hour and older ambiguous FAILED rows", () => {
    const now = new Date("2026-12-09T12:00:00Z");
    expect(
      isConfirmationOverdue(
        new Date(now.getTime() - PENDING_CONFIRMATION_ALERT_AFTER_MS - 1),
        now,
      ),
    ).toBe(true);
    expect(
      isConfirmationOverdue(new Date(now.getTime() - 60_000), now),
    ).toBe(false);

    expect(
      isAmbiguousFailureRecord({
        status: "FAILED",
        lastErrorCode: "KEY10014",
        rawResponseJson: "{}",
      }),
    ).toBe(true);
    expect(
      isAmbiguousFailureRecord({
        status: "FAILED",
        lastErrorCode: "INV90005",
        rawResponseJson: "{\"Status\":\"INV90005\"}",
      }),
    ).toBe(false);
    expect(
      isAmbiguousFailureRecord({
        status: "FAILED",
        lastErrorCode: "INVALID_BUYER_UBN",
        rawResponseJson: null,
      }),
    ).toBe(false);
  });
});
