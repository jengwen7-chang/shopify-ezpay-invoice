import type { ActionFunctionArgs } from "react-router";
import { issueInvoiceForOrder } from "~/services/invoice-workflow.server";
import { normalizeRestOrderWebhook } from "~/services/order-mapper";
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
      if (settings.autoIssueTrigger !== "orders_paid") {
        return;
      }

      const order = normalizeRestOrderWebhook(
        payload as Record<string, unknown>,
      );
      if (order.totalPrice <= 0) {
        return;
      }

      const ezpayConfig = await getDecryptedEzPayConfig(shop);
      if (!ezpayConfig) {
        // Release idempotency record so retries after merchant configures credentials can still run
        return { retryable: true };
      }

      const record = await issueInvoiceForOrder({ shop, admin, order });
      if (record.lastErrorCode === "NETWORK_AMBIGUOUS_ERROR") {
        return { retryable: true };
      }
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
