import type { ActionFunctionArgs } from "react-router";
import { issueInvoiceForOrder } from "~/services/invoice-workflow.server";
import { normalizeRestOrderWebhook } from "~/services/order-mapper";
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
  if (settings.autoIssueTrigger !== "orders_fulfilled") {
    return new Response("Skipped by trigger setting", { status: 200 });
  }

  const order = normalizeRestOrderWebhook(payload as Record<string, unknown>);
  if (order.totalPrice <= 0) {
    return new Response("Zero-amount order skipped", { status: 200 });
  }

  await issueInvoiceForOrder({ shop, admin, order });
  return new Response("OK", { status: 200 });
};
