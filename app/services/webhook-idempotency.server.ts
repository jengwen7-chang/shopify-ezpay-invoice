import prisma from "~/db.server";

const STALE_PROCESSING_MS = 60_000;

export interface WebhookHandlerOutcome {
  /**
   * Set `retryable: true` when processing could not complete due to missing credentials
   * or transient network error, so the webhook lock is released for future retries.
   */
  retryable?: boolean;
}

export interface WebhookIdempotencyResult {
  skipped: boolean;
  retryable?: boolean;
  /**
   * Another delivery of this webhook is still running. Do not run the handler
   * and do not delete its lock; ask Shopify to retry.
   */
  inProgress?: boolean;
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
): Promise<WebhookIdempotencyResult> {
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
      // Shopify times out after about 5 seconds and retries. Acknowledging that
      // retry with 200 would stop further retries even if this attempt later fails.
      return { skipped: false, inProgress: true };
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

/**
 * Map an idempotency result to the HTTP response Shopify should see.
 * In-progress and retryable outcomes are 503 so Shopify retries; a completed duplicate is 200.
 */
export function webhookOutcomeToResponse(
  outcome: WebhookIdempotencyResult,
): Response {
  if (outcome.inProgress) {
    return new Response("Still processing", { status: 503 });
  }
  if (outcome.retryable) {
    return new Response("Retry needed", { status: 503 });
  }
  if (outcome.skipped) {
    return new Response("Already processed", { status: 200 });
  }
  return new Response("OK", { status: 200 });
}
