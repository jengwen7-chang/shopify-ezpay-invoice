import { beforeEach, describe, expect, it, vi } from "vitest";

const webhookStore = new Map<
  string,
  { webhookId: string; shop: string; topic: string; status: string; updatedAt: Date }
>();

vi.mock("~/db.server", () => ({
  default: {
    webhookEvent: {
      create: vi.fn(
        async ({
          data,
        }: {
          data: { webhookId: string; shop: string; topic: string; status: string };
        }) => {
          if (webhookStore.has(data.webhookId)) {
            const err = new Error("Unique constraint failed") as Error & {
              code: string;
            };
            err.code = "P2002";
            throw err;
          }
          const row = { ...data, updatedAt: new Date() };
          webhookStore.set(data.webhookId, row);
          return row;
        },
      ),
      findUnique: vi.fn(
        async ({ where }: { where: { webhookId: string } }) =>
          webhookStore.get(where.webhookId) ?? null,
      ),
      update: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { webhookId: string };
          data: { status?: string; updatedAt?: Date };
        }) => {
          const cur = webhookStore.get(where.webhookId);
          if (!cur) throw new Error("Not found");
          const next = {
            ...cur,
            ...data,
            updatedAt: data.updatedAt ?? new Date(),
          };
          webhookStore.set(where.webhookId, next);
          return next;
        },
      ),
      updateMany: vi.fn(
        async ({
          where,
          data,
        }: {
          where: { webhookId: string; status: string; updatedAt: Date };
          data: { updatedAt: Date };
        }) => {
          const cur = webhookStore.get(where.webhookId);
          if (
            cur &&
            cur.status === where.status &&
            cur.updatedAt.getTime() === where.updatedAt.getTime()
          ) {
            webhookStore.set(where.webhookId, { ...cur, ...data });
            return { count: 1 };
          }
          return { count: 0 };
        },
      ),
      delete: vi.fn(async ({ where }: { where: { webhookId: string } }) => {
        webhookStore.delete(where.webhookId);
      }),
    },
  },
}));

import { parseRemainAmt } from "../app/services/invoice-workflow.server";
import {
  checkRateLimit,
  resetRateLimitBuckets,
} from "../app/services/rate-limit.server";
import {
  webhookOutcomeToResponse,
  withWebhookIdempotency,
} from "../app/services/webhook-idempotency.server";

describe("workflow helpers, idempotency & rate limiting", () => {
  beforeEach(() => {
    webhookStore.clear();
    resetRateLimitBuckets();
  });

  it("parses RemainAmt safely without treating empty string as zero", () => {
    expect(parseRemainAmt("", 350)).toBe(350);
    expect(parseRemainAmt("   ", 350)).toBe(350);
    expect(parseRemainAmt(undefined, 350)).toBe(350);
    expect(parseRemainAmt(null, 350)).toBe(350);
    expect(parseRemainAmt("0", 350)).toBe(0);
    expect(parseRemainAmt(0, 350)).toBe(0);
    expect(parseRemainAmt("200", 350)).toBe(200);
  });

  it("releases webhook idempotency lock when handler throws or signals retryable, and skips after COMPLETED", async () => {
    let calls = 0;

    // 1. Retryable failure (e.g. credentials not configured yet) releases lock
    const first = await withWebhookIdempotency(
      "wh-1",
      "test.myshopify.com",
      "ORDERS_PAID",
      async () => {
        calls += 1;
        return { retryable: true };
      },
    );
    expect(first).toEqual({ skipped: false, retryable: true });
    expect(webhookStore.has("wh-1")).toBe(false);

    // 2. Thrown exception also releases lock
    await expect(
      withWebhookIdempotency(
        "wh-1",
        "test.myshopify.com",
        "ORDERS_PAID",
        async () => {
          calls += 1;
          throw new Error("DB transient error");
        },
      ),
    ).rejects.toThrow("DB transient error");
    expect(webhookStore.has("wh-1")).toBe(false);

    // 3. Subsequent retry succeeds and marks COMPLETED
    const third = await withWebhookIdempotency(
      "wh-1",
      "test.myshopify.com",
      "ORDERS_PAID",
      async () => {
        calls += 1;
      },
    );
    expect(third).toEqual({ skipped: false });
    expect(webhookStore.get("wh-1")?.status).toBe("COMPLETED");

    // 4. Duplicate delivery after COMPLETED is skipped
    const fourth = await withWebhookIdempotency(
      "wh-1",
      "test.myshopify.com",
      "ORDERS_PAID",
      async () => {
        calls += 1;
      },
    );
    expect(fourth).toEqual({ skipped: true });
    expect(calls).toBe(3);
  });

  it("does not acknowledge a duplicate webhook while the first delivery is still processing", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const first = withWebhookIdempotency(
      "wh-inflight",
      "test.myshopify.com",
      "ORDERS_PAID",
      async () => {
        await gate;
      },
    );

    await vi.waitFor(() => {
      expect(webhookStore.has("wh-inflight")).toBe(true);
    });

    const duplicate = await withWebhookIdempotency(
      "wh-inflight",
      "test.myshopify.com",
      "ORDERS_PAID",
      async () => {
        throw new Error("duplicate should not run");
      },
    );

    expect(duplicate).toEqual({ skipped: false, inProgress: true });
    expect(webhookOutcomeToResponse(duplicate).status).toBe(503);
    expect(webhookStore.get("wh-inflight")?.status).toBe("PROCESSING");

    release();
    await expect(first).resolves.toEqual({ skipped: false });
    expect(webhookStore.get("wh-inflight")?.status).toBe("COMPLETED");
    expect(
      webhookOutcomeToResponse({ skipped: true }).status,
    ).toBe(200);
  });

  it("enforces sliding-window rate limits", () => {
    const t0 = 1_000_000;
    expect(checkRateLimit("k1", 2, 10_000, t0).allowed).toBe(true);
    expect(checkRateLimit("k1", 2, 10_000, t0 + 100).allowed).toBe(true);
    const blocked = checkRateLimit("k1", 2, 10_000, t0 + 200);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(9);

    // Allowed again after window expires
    expect(checkRateLimit("k1", 2, 10_000, t0 + 10_001).allowed).toBe(true);
  });
});
