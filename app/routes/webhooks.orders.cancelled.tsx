import type { ActionFunctionArgs } from "react-router";
import { handleOrderCancelledInvoice } from "~/services/invoice-workflow.server";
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
      if (!settings.autoVoidOnCancel) {
        return;
      }

      const ezpayConfig = await getDecryptedEzPayConfig(shop);
      if (!ezpayConfig) {
        return { retryable: true };
      }

      const orderId = extractNumericShopifyId(
        String((payload as Record<string, unknown>).id ?? ""),
      );
      await handleOrderCancelledInvoice({
        shop,
        admin,
        shopifyOrderId: orderId,
        reason: "訂單取消",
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
