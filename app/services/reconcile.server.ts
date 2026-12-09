import prisma from "~/db.server";
import {
  reconcilePaidOrders,
  shouldRunDailyReconcile,
  type ReconcileOrderInput,
} from "./invoice-policy";
import type { AdminGraphqlClient } from "./shopify-order.server";

const PAID_ORDERS_QUERY = `#graphql
  query EzPayReconcileOrders($query: String!) {
    orders(first: 50, query: $query) {
      nodes {
        id
        name
        cancelledAt
        displayFinancialStatus
        currentTotalPriceSet {
          shopMoney { amount }
        }
      }
    }
  }
`;

export async function fetchRecentPaidOrders(
  admin: AdminGraphqlClient,
  now: Date = new Date(),
): Promise<ReconcileOrderInput[]> {
  const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();
  const res = await admin.graphql(PAID_ORDERS_QUERY, {
    variables: { query: `financial_status:paid created_at:>=${since}` },
  });
  const json = (await res.json()) as {
    data?: { orders?: { nodes?: Array<Record<string, unknown>> } };
  };
  const nodes = json.data?.orders?.nodes ?? [];
  return nodes.map((node) => ({
    id: String(node.id ?? "").replace(/\D/g, "") || String(node.id ?? ""),
    name: String(node.name ?? ""),
    currentTotalPrice: Math.round(
      Number(
        (node.currentTotalPriceSet as { shopMoney?: { amount?: string } } | undefined)
          ?.shopMoney?.amount ?? 0,
      ),
    ),
    financialStatus: String(node.displayFinancialStatus ?? "paid").toLowerCase(),
    cancelledAt: typeof node.cancelledAt === "string" ? node.cancelledAt : null,
  }));
}

export async function reconcileShop(
  shop: string,
  orders: ReconcileOrderInput[],
  now: Date = new Date(),
) {
  const invoices = await prisma.invoiceRecord.findMany({ where: { shop } });
  const findings = reconcilePaidOrders(
    orders,
    invoices.map((row) => ({
      shopifyOrderId: row.shopifyOrderId,
      status: row.status,
      totalAmt: row.totalAmt,
      createdAt: row.createdAt,
      invoiceNumber: row.invoiceNumber,
      createStatusTime: row.createStatusTime,
      lastErrorCode: row.lastErrorCode,
    })),
    now,
  );
  await prisma.shopSettings.update({
    where: { shop },
    data: {
      lastReconcileAt: now,
      lastReconcileJson: JSON.stringify(findings),
    },
  });
  return findings;
}

/**
 * Daily comparison of paid Shopify orders and local invoice rows.
 * Does not issue invoices. Failures for one shop do not stop the others.
 */
export async function runDueReconcile(now: Date = new Date()): Promise<void> {
  const shops = await prisma.shopSettings.findMany({
    select: { shop: true, lastReconcileAt: true },
  });
  for (const shop of shops) {
    if (!shouldRunDailyReconcile(shop.lastReconcileAt, now)) continue;
    try {
      const { unauthenticated } = await import("~/shopify.server");
      const { admin } = await unauthenticated.admin(shop.shop);
      const orders = await fetchRecentPaidOrders(admin, now);
      await reconcileShop(shop.shop, orders, now);
    } catch (err) {
      console.error(
        "[ezpay] reconcile shop failed",
        err instanceof Error ? err.name : "error",
      );
    }
  }
}
