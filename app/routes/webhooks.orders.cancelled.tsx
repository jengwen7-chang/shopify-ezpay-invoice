import type { ActionFunctionArgs } from "react-router";
import {
  handleOrderCancelledInvoice,
  InvoiceIssueBusyError,
  invoiceIssueNeedsWebhookRetry,
} from "~/services/invoice-workflow.server";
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
      if (!settings.autoVoidOnCancel) {
        return;
      }

      const ezpayConfig = await getDecryptedEzPayConfig(shop);
      if (!ezpayConfig) {
        return { retryable: true };
      }

      const body = payload as Record<string, unknown>;
      const orderId = extractNumericShopifyId(String(body.id ?? ""));
      const fulfillment = body.fulfillment_status;
      try {
        const record = await handleOrderCancelledInvoice({
          shop,
          admin,
          shopifyOrderId: orderId,
          reason: "訂單取消",
          fulfillmentStatus:
            fulfillment == null || fulfillment === ""
              ? null
              : String(fulfillment),
        });
        if (record && invoiceIssueNeedsWebhookRetry(record)) {
          return { retryable: true };
        }
      } catch (err) {
        if (err instanceof InvoiceIssueBusyError) {
          return { retryable: true };
        }
        throw err;
      }
    },
  );

  return webhookOutcomeToResponse(outcome);
};
