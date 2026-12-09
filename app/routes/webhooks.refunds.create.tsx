import type { ActionFunctionArgs } from "react-router";
import { refundItemTitle, resolveRefundAmount } from "~/services/invoice-policy";
import { handleOrderRefundAllowance } from "~/services/invoice-workflow.server";
import { extractNumericShopifyId } from "~/services/order-mapper";
import {
  getDecryptedEzPayConfig,
  getOrCreateShopSettings,
} from "~/services/settings.server";
import {
  webhookOutcomeToResponse,
  withWebhookIdempotency,
} from "~/services/webhook-idempotency.server";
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

      const decision = resolveRefundAmount({
        transactions: Array.isArray(body.transactions)
          ? (body.transactions as Array<Record<string, unknown>>)
          : [],
        refund_line_items: Array.isArray(body.refund_line_items)
          ? (body.refund_line_items as Array<Record<string, unknown>>)
          : [],
        shipping:
          body.shipping && typeof body.shipping === "object"
            ? (body.shipping as { amount?: unknown; tax?: unknown })
            : null,
        taxes_included:
          body.taxes_included === false
            ? false
            : body.taxes_included === true
              ? true
              : null,
      });
      if (decision.action === "retry") {
        return { retryable: true };
      }
      if (decision.action !== "amount") {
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
        refundAmount: decision.amount,
        itemName: refundItemTitle(body),
      });
    },
  );

  return webhookOutcomeToResponse(outcome);
};
