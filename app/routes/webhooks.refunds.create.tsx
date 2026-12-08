import type { ActionFunctionArgs } from "react-router";
import { handleOrderRefundAllowance } from "~/services/invoice-workflow.server";
import { extractNumericShopifyId } from "~/services/order-mapper";
import {
  getDecryptedEzPayConfig,
  getOrCreateShopSettings,
} from "~/services/settings.server";
import { withWebhookIdempotency } from "~/services/webhook-idempotency.server";
import { authenticate } from "~/shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload, webhookId, admin } =
    await authenticate.webhook(request);

  const outcome = await withWebhookIdempotency(
    webhookId,
    shop,
    topic,
    async () => {
      const settings = await getOrCreateShopSettings(shop);
      if (!settings.autoAllowanceOnRefund) {
        return;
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
        (sum, item) =>
          sum + Number(item.subtotal ?? 0) + Number(item.total_tax ?? 0),
        0,
      );

      const refundAmount = Math.round(
        txRefundTotal > 0 ? txRefundTotal : lineRefundTotal,
      );
      if (refundAmount <= 0) {
        return;
      }

      const ezpayConfig = await getDecryptedEzPayConfig(shop);
      if (!ezpayConfig) {
        return { retryable: true };
      }

      await handleOrderRefundAllowance({
        shop,
        admin,
        shopifyOrderId: orderId,
        shopifyRefundId: refundId || undefined,
        refundAmount,
      });
    },
  );

  if (outcome.skipped) {
    return new Response("Already processed", { status: 200 });
  }
  if (outcome.retryable) {
    return new Response("Retry needed", { status: 503 });
  }
  return new Response("OK", { status: 200 });
};
