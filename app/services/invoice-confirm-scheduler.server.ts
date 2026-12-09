import { confirmPendingInvoices } from "./invoice-issue.server";
import { invoiceConfirmIntervalMs } from "./invoice-outcome";
import { retryDueInvoiceVoids } from "./invoice-workflow.server";
import { runDueReconcile } from "./reconcile.server";

/**
 * Re-checks invoices stuck after an uncertain ezPay response.
 * Runs inside the same Node process as `npm start` / Docker / Fly.io / Render.
 * `unref` so the timer does not keep a closed process alive.
 */
export function startInvoiceConfirmScheduler(): void {
  const globalState = globalThis as typeof globalThis & {
    __ezpayInvoiceConfirmScheduler?: boolean;
  };
  if (globalState.__ezpayInvoiceConfirmScheduler) {
    return;
  }
  globalState.__ezpayInvoiceConfirmScheduler = true;

  const run = () => {
    void confirmPendingInvoices().catch((err: unknown) => {
      console.error(
        "[ezpay] pending-invoice check failed",
        err instanceof Error ? err.name : "error",
      );
    });
    void retryDueInvoiceVoids().catch((err: unknown) => {
      console.error(
        "[ezpay] void retry failed",
        err instanceof Error ? err.name : "error",
      );
    });
    void runDueReconcile().catch((err: unknown) => {
      console.error(
        "[ezpay] reconcile failed",
        err instanceof Error ? err.name : "error",
      );
    });
  };

  const timer = setInterval(
    run,
    invoiceConfirmIntervalMs(process.env.INVOICE_CONFIRM_INTERVAL_MS),
  );
  timer.unref?.();
}
