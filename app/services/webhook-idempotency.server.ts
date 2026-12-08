import prisma from "~/db.server";

const STALE_PROCESSING_MS = 60_000;

export interface WebhookHandlerOutcome {
  /**
   * Set `retryable: true` when processing could not complete due to missing credentials
   * or transient network error, so the webhook lock is released for future retries.
   */
  retryable?: boolean;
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
 * Atomically claim a Shopify webhook event for processing, mark COMPLETED only on success,
 * and release the lock if the handler throws or signals `retryable: true`.
 */
export async function withWebhookIdempotency(
  webhookId: string | undefined,
  shop: string,
  topic: string,
  handler: () => Promise<WebhookHandlerOutcome | void>,
): Promise<{ skipped: boolean; retryable?: boolean }> {
  if (!webhookId) {
    const res = await handler();
    return { skipped: false, retryable: res?.retryable };
  }

  let acquired = false;
  try {
    await prisma.webhookEvent.create({
      data: {
        webhookId,
        shop,
        topic,
        status: "PROCESSING",
      },
    });
    acquired = true;
  } catch (err) {
    if (!isUniqueConstraintError(err)) {
      throw err;
    }

    const existing = await prisma.webhookEvent.findUnique({
      where: { webhookId },
    });
    if (!existing) {
      return { skipped: true };
    }
    if (existing.status === "COMPLETED") {
      return { skipped: true };
    }

    const ageMs = Date.now() - existing.updatedAt.getTime();
    if (ageMs < STALE_PROCESSING_MS) {
      return { skipped: true };
    }

    // Reclaim stale PROCESSING lock atomically
    const reclaimed = await prisma.webhookEvent.updateMany({
      where: {
        webhookId,
        status: "PROCESSING",
        updatedAt: existing.updatedAt,
      },
      data: {
        updatedAt: new Date(),
      },
    });
    if (reclaimed.count === 0) {
      return { skipped: true };
    }
    acquired = true;
  }

  if (!acquired) {
    return { skipped: true };
  }

  try {
    const outcome = await handler();
    if (outcome?.retryable) {
      await prisma.webhookEvent
        .delete({ where: { webhookId } })
        .catch(() => undefined);
      return { skipped: false, retryable: true };
    }

    await prisma.webhookEvent.update({
      where: { webhookId },
      data: { status: "COMPLETED" },
    });
    return { skipped: false };
  } catch (err) {
    await prisma.webhookEvent
      .delete({ where: { webhookId } })
      .catch(() => undefined);
    throw err;
  }
}
