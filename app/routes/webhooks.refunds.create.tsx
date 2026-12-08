import type { ActionFunctionArgs } from "react-router";
import prisma from "~/db.server";
import { createAllowanceRecord } from "~/services/invoice-workflow.server";
import { extractNumericShopifyId } from "~/services/order-mapper";
import { getOrCreateShopSettings } from "~/services/settings.server";
import { claimWebhookEvent } from "~/services/webhook-idempotency.server";
import { authenticate } from "~/shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, webhookId, admin } =
    await authenticate.webhook(request);

  const claimed = await claimWebhookEvent(webhookId, shop, topic);
  if (!claimed) {
    return new Response("Already processed", { status: 200 });
  }

  const settings = await getOrCreateShopSettings(shop);
  if (!settings.autoAllowanceOnRefund) {
    return new Response("Auto-allowance disabled", { status: 200 });
  }

  const body = payload as Record<string, unknown>;
  const orderId = extractNumericShopifyId(String(body.order_id ?? ""));
  const refundId = extractNumericShopifyId(String(body.id ?? ""));

  const transactions = Array.isArray(body.transactions)
    ? (body.transactions as Array<Record<string, unknown>>)
    : [];
  const txRefundTotal = transactions.reduce((sum, tx) => {
    if (tx.kind === "refund" && tx.status === "success") {
      return sum + Number(tx.amount ?? 0);
    }
    return sum;
  }, 0);

  const refundLineItems = Array.isArray(body.refund_line_items)
    ? (body.refund_line_items as Array<Record<string, unknown>>)
    : [];
  const lineRefundTotal = refundLineItems.reduce(
    (sum, item) => sum + Number(item.subtotal ?? 0) + Number(item.total_tax ?? 0),
    0,
  );

  const refundAmount = Math.round(txRefundTotal > 0 ? txRefundTotal : lineRefundTotal);
  if (refundAmount <= 0) {
    return new Response("No positive refund amount", { status: 200 });
  }

  const invoice = await prisma.invoiceRecord.findFirst({
    where: {
      shop,
      shopifyOrderId: orderId,
      status: { in: ["ISSUED", "ALLOWANCE_PARTIAL"] },
    },
    orderBy: { createdAt: "desc" },
  });

  if (invoice && invoice.remainAmt > 0) {
    const cappedAmount = Math.min(refundAmount, invoice.remainAmt);
    await createAllowanceRecord({
      shop,
      admin,
      invoiceRecordId: invoice.id,
      amount: cappedAmount,
      itemName: "訂單退款折讓",
      confirmImmediately: true,
      shopifyRefundId: refundId || undefined,
    });
  }

  return new Response("OK", { status: 200 });
};
