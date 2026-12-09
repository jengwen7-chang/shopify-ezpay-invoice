import { randomUUID } from "node:crypto";
import prisma from "~/db.server";
import {
  DEFAULT_EZPAY_TIMEOUT_MS,
  ISSUE_LOCK_TTL_MS,
} from "./invoice-outcome";

/** Long enough for one ezPay call. The issuer renews this before every call. */
export function currentLockTtlMs(): number {
  const configured = Number(process.env.EZPAY_REQUEST_TIMEOUT_MS);
  const callMs =
    Number.isFinite(configured) && configured >= 1000 && configured <= 120_000
      ? configured
      : DEFAULT_EZPAY_TIMEOUT_MS;
  return Math.max(ISSUE_LOCK_TTL_MS, callMs + 30_000);
}

export async function renewOrderIssueLock(
  shop: string,
  shopifyOrderId: string,
): Promise<void> {
  await prisma.invoiceIssueLock.updateMany({
    where: { shop, shopifyOrderId },
    data: { expiresAt: new Date(Date.now() + currentLockTtlMs()) },
  });
}

export class InvoiceIssueBusyError extends Error {
  readonly code = "ISSUE_IN_PROGRESS";

  constructor() {
    super("此訂單的發票正在處理中，請稍後再試。");
    this.name = "InvoiceIssueBusyError";
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: string }).code === "P2002"
  );
}

/**
 * One issuer at a time for a Shopify order, including across processes that share the database.
 * A crash leaves the row until `expiresAt`; the next attempt deletes it and continues.
 */
export async function withOrderIssueLock<T>(
  shop: string,
  shopifyOrderId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const owner = randomUUID();
  const now = new Date();
  await prisma.invoiceIssueLock.deleteMany({
    where: { shop, shopifyOrderId, expiresAt: { lt: now } },
  });

  try {
    await prisma.invoiceIssueLock.create({
      data: {
        shop,
        shopifyOrderId,
        owner,
        expiresAt: new Date(Date.now() + currentLockTtlMs()),
      },
    });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      throw new InvoiceIssueBusyError();
    }
    throw err;
  }

  try {
    return await fn();
  } finally {
    await prisma.invoiceIssueLock
      .deleteMany({ where: { shop, shopifyOrderId, owner } })
      .catch(() => undefined);
  }
}
