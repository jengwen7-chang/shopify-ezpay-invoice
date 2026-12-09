import type { ActionFunctionArgs } from "react-router";
import { issueFromShopifyWebhook } from "~/services/invoice-workflow.server";
import { normalizeRestOrderWebhook } from "~/services/order-mapper";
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

      return issueFromShopifyWebhook({ shop, admin, order });
    },
  );

  return webhookOutcomeToResponse(outcome);
};
