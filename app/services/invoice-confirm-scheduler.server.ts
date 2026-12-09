import { confirmPendingInvoices } from "./invoice-issue.server";

const DEFAULT_INTERVAL_MS = 120_000;

function readIntervalMs(): number {
  const parsed = Number(process.env.INVOICE_CONFIRM_INTERVAL_MS);
  if (Number.isFinite(parsed) && parsed >= 15_000 && parsed <= 3_600_000) {
    return parsed;
  }
  return DEFAULT_INTERVAL_MS;
}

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
  };

  const starter = setTimeout(run, 15_000);
  const timer = setInterval(run, readIntervalMs());
  starter.unref?.();
  timer.unref?.();
}
